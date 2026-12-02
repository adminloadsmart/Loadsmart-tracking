import type Redis from 'ioredis';
import { locationTimeMs, type LocationRow } from './intugine.contract';

/** Intugine's latest ETA for one of our trips (load or created trip id). */
export const simEtaKey = (tripId: string) => `trk:trip:${tripId}:sim-eta`;
/** Kept a week after the last poll: a running SIM trip rewrites it every poll. */
const SIM_ETA_TTL_S = 7 * 86_400;

/**
 * The ETA Intugine puts on each status row: `curr_ETA` = the location's time + OSM car time to
 * the drop (`time_remained`). It allows for no halts or truck pace, and moves only with a new
 * location. The tracking screen shows it only when our own ETA can't be worked out.
 */
export interface SimProviderEta {
  etaAtMs: number;
  /** When the location it was computed from was taken. */
  asOfMs: number;
  distanceRemainedM: number | null;
  timeRemainedS: number | null;
}

/** The row's ETA; null when it has none (or an unreadable one). */
export function simProviderEtaOf(row: LocationRow): SimProviderEta | null {
  const asOfMs = locationTimeMs(row);
  const etaAtMs = row.curr_ETA ? Date.parse(row.curr_ETA) : NaN;
  if (asOfMs === null || Number.isNaN(etaAtMs)) return null;
  return {
    etaAtMs,
    asOfMs,
    distanceRemainedM: row.distance_remained ?? null,
    timeRemainedS: row.time_remained ?? null,
  };
}

/** The ETA of the newest row that has one. */
export function latestSimProviderEta(rows: readonly LocationRow[]): SimProviderEta | null {
  let latest: SimProviderEta | null = null;
  for (const row of rows) {
    const eta = simProviderEtaOf(row);
    if (eta && (!latest || eta.asOfMs > latest.asOfMs)) latest = eta;
  }
  return latest;
}

export interface SimEtaStore {
  /** Keeps the ETA unless a newer one (by location time) is already saved. */
  save(tripId: string, eta: SimProviderEta): Promise<void>;
  read(tripId: string): Promise<SimProviderEta | null>;
}

export class RedisSimEtas implements SimEtaStore {
  constructor(private readonly redis: Redis) {}

  async save(tripId: string, eta: SimProviderEta): Promise<void> {
    const key = simEtaKey(tripId);
    // Polls of one Intugine trip never overlap (fixed job id), so read-then-write is safe.
    if (eta.asOfMs <= (Number(await this.redis.hget(key, 'asOf')) || 0)) return;
    await this.redis
      .multi()
      .hset(key, {
        etaAt: String(eta.etaAtMs),
        asOf: String(eta.asOfMs),
        distanceRemainedM: eta.distanceRemainedM === null ? '' : String(eta.distanceRemainedM),
        timeRemainedS: eta.timeRemainedS === null ? '' : String(eta.timeRemainedS),
      })
      .expire(key, SIM_ETA_TTL_S)
      .exec();
  }

  async read(tripId: string): Promise<SimProviderEta | null> {
    const raw = await this.redis.hgetall(simEtaKey(tripId));
    if (!raw.etaAt || !raw.asOf) return null;
    return {
      etaAtMs: Number(raw.etaAt),
      asOfMs: Number(raw.asOf),
      distanceRemainedM: raw.distanceRemainedM ? Number(raw.distanceRemainedM) : null,
      timeRemainedS: raw.timeRemainedS ? Number(raw.timeRemainedS) : null,
    };
  }
}
