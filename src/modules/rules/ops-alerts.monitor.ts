import type Redis from 'ioredis';
import type { Logger } from 'pino';
import type { SimTripRow } from '../ingest-sim';
import type { MainDataRepository, MainLoad } from '../main-data';
import { AFTER_DELIVERY_STATUSES } from '../trips/trip-state';
import { RULE_DEFAULTS } from './defaults';
import { tripEtaKey } from './delay.monitor';
import type { RuleEngine } from './rule-engine';
import { alertId, num } from './rule-helpers';
import type { AlertChange, RulesRepository } from './rules.repository';
import { Effects, type AlertOp, type RuleId } from './rule.types';

/** The SIM rows the consent check needs (SimTripRepository satisfies it). */
export interface SimConsentLookup {
  liveRows(): Promise<SimTripRow[]>;
}

/** Alerts this monitor holds open, `ruleId|tripId|tenantId|vehicleId|anchorMs` — closed once the
 *  condition is gone (consent given, the bill extended, the load delivered). */
const OPEN_SET = 'trk:ops-alerts:open';
const IN_TRANSIT_TO_DROP = 'in_transit_unloading';
/** The goods move on the e-way bill from loading until delivery: an expired bill is flagged at
 *  any of these stages; "expires before the ETA" only on the way to the drop. */
const EWAY_STAGES = ['reached_loading', 'loaded', IN_TRANSIT_TO_DROP, 'reached_unloading'] as const;

type Wanted = Map<
  string,
  { op: Extract<AlertOp, { op: 'raise' }>; tenantId: string; vehicleId: string }
>;

/**
 * Tracking Scope of Work (7 Dec 2026) §9 — the time-driven alerts Loadsmart's Tracking team works
 * from (scheduler leader, each tick):
 *  - CONSENT-SIM: the driver has not given SIM consent `alertAfterMin` (2 h) after it was asked
 *    (the SIM row is created when the memo is accepted — Truck assigned);
 *  - EWAY-EXPIRY: from reached loading point to delivery, the e-way bill has expired (critical);
 *    on the way to the drop, also when it expires before the ETA (warning). The ETA is the tracking ETA, else Tracking's hand-entered one.
 * It also closes every alert still open on a load that has been delivered (`load_delivered`).
 * Raised with deterministic ids (replays are no-ops) and closed when the condition is gone.
 */
export class OpsAlertsMonitor {
  constructor(
    private readonly redis: Redis,
    private readonly mainData: MainDataRepository,
    private readonly repository: RulesRepository,
    private readonly engine: RuleEngine,
    private readonly logger: Logger,
    private readonly simTrips: SimConsentLookup | null = null,
  ) {}

  async tick(nowMs = Date.now()): Promise<AlertChange[]> {
    const wanted: Wanted = new Map();
    await this.consentPending(nowMs, wanted);
    await this.ewayBillExpiry(nowMs, wanted);

    const raises = new Map<string, Effects>();
    const effectsFor = (tenantId: string, vehicleId: string) => {
      const key = `${tenantId}|${vehicleId}`;
      if (!raises.has(key)) raises.set(key, new Effects());
      return raises.get(key)!;
    };
    for (const [member, want] of wanted) {
      const effects = effectsFor(want.tenantId, want.vehicleId);
      effects.alert(want.op);
      // Raised as a warning earlier (a replay of the raise is a no-op): move it up.
      if (want.op.severity === 'critical') {
        effects.alert({
          op: 'escalate',
          id: want.op.id,
          severity: 'critical',
          payload: want.op.payload,
        });
      }
      await this.redis.sadd(OPEN_SET, member);
    }
    for (const member of await this.redis.smembers(OPEN_SET)) {
      if (wanted.has(member)) continue;
      const [ruleId, tripId, tenantId, vehicleId, anchorMs] = member.split('|');
      effectsFor(tenantId, vehicleId).alert({
        op: 'close',
        id: alertId(`${ruleId}:${tripId}`, Number(anchorMs)),
        reason: 'condition_cleared',
      });
      await this.redis.srem(OPEN_SET, member);
    }
    // Any alert still open once its load is delivered (a delay, a halt, consent, …) closes with it.
    for (const open of await this.repository.openAlertsOnLoadsIn(AFTER_DELIVERY_STATUSES, 5_000)) {
      effectsFor(open.tenantId, open.vehicleId).alert({
        op: 'close',
        id: open.id,
        reason: 'load_delivered',
      });
    }
    if (raises.size === 0) return [];
    return this.repository.applyEffects(
      [...raises.entries()].map(([key, effects]) => {
        const [tenantId, vehicleId] = key.split('|');
        return { tenantId, vehicleId, episodes: [], alerts: effects.alerts, notices: [] };
      }),
    );
  }

  private async consentPending(nowMs: number, wanted: Wanted): Promise<void> {
    if (!this.simTrips) return;
    for (const row of await this.simTrips.liveRows()) {
      if (row.state !== 'awaiting_consent' || !row.vehicleId) continue;
      const setting = (await this.engine.settings(row.tenantId, nowMs)).get('CONSENT-SIM');
      if (!setting?.enabled) continue;
      const askedMs = (row.consentRequestedAt ?? row.createdAt).getTime();
      const afterMin = num(setting.params, 'alertAfterMin');
      if (nowMs - askedMs < afterMin * 60_000) continue;
      this.want(wanted, 'CONSENT-SIM', row.tripId, row.tenantId, row.vehicleId, askedMs, {
        severity: 'medium',
        title: `Driver has not given SIM consent for ${Math.floor(afterMin / 60)}+ hours`,
        payload: { phone: row.phone, askedAt: new Date(askedMs).toISOString() },
      });
    }
  }

  private async ewayBillExpiry(nowMs: number, wanted: Wanted): Promise<void> {
    const loads = await this.mainData.loadsByStatus(null, EWAY_STAGES, 50_000);
    for (const load of loads) {
      if (!load.vehicleId || !load.ewayBillExpiresAt) continue;
      const setting = (await this.engine.settings(load.tenantId, nowMs)).get('EWAY-EXPIRY');
      if (!setting?.enabled) continue;
      const expiresMs = load.ewayBillExpiresAt.getTime();
      const etaMs = load.status === IN_TRANSIT_TO_DROP ? await this.etaToDrop(load) : null;
      const expired = expiresMs <= nowMs;
      const beforeEta =
        etaMs !== null && expiresMs < etaMs + num(setting.params, 'marginMin') * 60_000;
      if (!expired && !beforeEta) continue;
      this.want(wanted, 'EWAY-EXPIRY', load.id, load.tenantId, load.vehicleId, expiresMs, {
        severity: expired ? 'critical' : 'warning',
        title: expired
          ? 'E-way bill expired on the road'
          : 'E-way bill expires before the truck reaches the drop',
        payload: {
          ewayBillNumber: load.ewayBillNumber ?? null,
          expiresAt: load.ewayBillExpiresAt.toISOString(),
          etaAt: etaMs === null ? null : new Date(etaMs).toISOString(),
        },
      });
    }
  }

  /** The tracking ETA to the drop, else Tracking's revised one (a FASTag-only load). */
  private async etaToDrop(load: MainLoad): Promise<number | null> {
    const eta = await this.redis.hget(tripEtaKey(load.id), 'etaAt');
    if (eta) return Number(eta);
    return load.manualEta?.target === 'unloading' ? load.manualEta.etaAt.getTime() : null;
  }

  private want(
    wanted: Wanted,
    ruleId: RuleId,
    tripId: string,
    tenantId: string,
    vehicleId: string,
    anchorMs: number,
    alert: { severity: 'warning' | 'medium' | 'critical'; title: string; payload: object },
  ): void {
    const dedupeKey = `${ruleId}:${tripId}`;
    wanted.set([ruleId, tripId, tenantId, vehicleId, anchorMs].join('|'), {
      tenantId,
      vehicleId,
      op: {
        op: 'raise',
        id: alertId(dedupeKey, anchorMs),
        ruleId,
        severity: alert.severity,
        audience: RULE_DEFAULTS[ruleId]!.audience,
        title: alert.title,
        tripId,
        dedupeKey,
        occurredAt: anchorMs,
        payload: { ...alert.payload },
      },
    });
    this.logger.debug({ ruleId, tripId }, 'Ops alert due');
  }
}
