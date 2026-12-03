import { randomUUID } from 'crypto';
import { DataSource } from 'typeorm';
import type { SimConsentStatus } from './intugine.contract';

export type SimTripState =
  'awaiting_consent' | 'consented' | 'active' | 'paused' | 'ended' | 'unsupported' | 'failed';

export interface SimTripRow {
  id: string;
  tenantId: string;
  tripId: string;
  vehicleId: string;
  driverId: string | null;
  phone: string;
  operator: string | null;
  consentStatus: SimConsentStatus;
  consentSuggestion: string | null;
  consentRequestedAt: Date | null;
  consentLastCheckedAt: Date | null;
  consentExpiresAt: Date | null;
  state: SimTripState;
  intugineTripId: string | null;
  /** The running Intugine trip this row took over from the previous driver's number: once this
   *  number consents, its `tel` is updated instead of a new trip being started. */
  carriedIntugineTripId: string | null;
  attempts: number;
  lastError: string | null;
  /** A start-trip call was made (so Intugine may hold a trip even if we never saw its id). */
  startAttempted: boolean;
  /** The load found a valid consent for this number already on file (shown as "Valid"). */
  consentReused: boolean;
  /** Furthest load stage whose consent re-check ran (see consentStageOf). */
  consentStage: number;
  endReason: string | null;
  createdAt: Date;
}

export interface NewSimTrip {
  tenantId: string;
  tripId: string;
  vehicleId: string;
  driverId: string | null;
  phone: string;
  /** A valid consent is already on file for the number: the row starts consented, no SMS. */
  reusedConsent?: boolean;
}

/** What a consent answer (or failure) changes on a row. */
export interface ConsentUpdate {
  state: SimTripState;
  consentStatus?: SimConsentStatus;
  operator?: string | null;
  consentSuggestion?: string | null;
  /** Stamps consent_last_checked_at. */
  checkedAt: Date;
  /** Stamps consent_requested_at (first answer only; kept once set). */
  requestedAt?: Date;
  expiresAt?: Date;
  endReason?: string | null;
  /** Counts the failed call and records why; a successful call resets both. */
  error?: string | null;
}

/**
 * The second check of a new row comes this soon: the operator's first answer is often PENDING for
 * a driver who approves (or whose approval Intugine sees) a moment later. Costs one more SMS when
 * the number really is pending; after it the checks are `checkIntervalMs` apart. Not sooner: a Jio
 * number is said to need 12 minutes between tries.
 */
export const FIRST_RECHECK_MS = 15 * 60_000;

/** Asked exactly once so far: its next check is the early one. */
export function isFirstRecheck(row: SimTripRow): boolean {
  return (
    !!row.consentRequestedAt &&
    row.consentLastCheckedAt?.getTime() === row.consentRequestedAt.getTime()
  );
}

/** What the consent flow needs from storage (a fake in tests). */
export interface SimTripStore {
  /** The trip's row unless it has finished (ended, unsupported or failed). */
  findLiveByTrip(tripId: string): Promise<SimTripRow | null>;
  /** The trip's newest row, finished or not (what the console's consent status is read from). */
  findLatestByTrip(tripId: string): Promise<SimTripRow | null>;
  /** Null if another process created the live row first. */
  insert(input: NewSimTrip): Promise<SimTripRow | null>;
  /**
   * The driver's number changed on a running trip: atomically ends `row` (`driver_changed`) and
   * opens the new number's row carrying `row`'s Intugine trip. Null if `row` was no longer live.
   */
  handOver(
    row: SimTripRow,
    next: { phone: string; driverId: string | null; reusedConsent: boolean },
    now: Date,
  ): Promise<SimTripRow | null>;
  /** Finished rows still holding a carried Intugine trip (the new number never consented). */
  finishedWithCarriedTrip(): Promise<SimTripRow[]>;
  /** The carried Intugine trip was ended. */
  clearCarried(id: string): Promise<void>;
  updateConsent(id: string, update: ConsentUpdate): Promise<void>;
  /** Records that the consent re-check for this load stage ran. */
  setConsentStage(id: string, stage: number): Promise<void>;
  /** Rows waiting on consent that have not been checked for `intervalMs` (or never), and those due their early re-check. */
  awaitingConsentDue(now: Date, intervalMs: number, limit: number): Promise<SimTripRow[]>;
  /** Every row that has not finished. */
  liveRows(): Promise<SimTripRow[]>;
  /** Running trips (started on Intugine) not polled for `intervalMs`, least recently polled first. */
  activeDue(now: Date, intervalMs: number, limit: number): Promise<SimTripRow[]>;
  /**
   * A poll finished. Stamps `last_polled_at`; `lastPointAt` (newest point published, if any) only
   * moves forward; `error` records a failed poll and is cleared by the next good one.
   */
  markPolled(id: string, now: Date, result: { lastPointAt?: Date; error?: string }): Promise<void>;
  /** Of these loads, the ones whose SIM row for the SAME number already ended as unsupported / failed
   *  (never ask again). A new driver after a truck change is a new number, so is asked afresh. */
  loadsWithFinishedConsent(
    loads: Array<{ id: string; phone: string | null }>,
  ): Promise<Set<string>>;
  /** Another trip already using this number on Intugine. */
  activeByPhone(phone: string, exceptTripId: string): Promise<SimTripRow | null>;
  /** Records the payload about to be sent, before the call, so a lost response can be traced. */
  markStarting(id: string, payload: unknown): Promise<void>;
  /** The trip is running on Intugine. */
  markStarted(row: SimTripRow, intugineTripId: string, now: Date): Promise<void>;
  /** A start attempt failed; the row stays and is retried. */
  recordError(id: string, message: string): Promise<void>;
  /** Finishes the row. */
  markEnded(
    row: SimTripRow,
    end: { state: 'ended' | 'unsupported' | 'failed'; reason: string; now: Date },
  ): Promise<void>;
}

const COLUMNS = `
  id, tenant_id AS "tenantId", load_id AS "tripId", vehicle_id AS "vehicleId",
  driver_id AS "driverId", phone, operator,
  operator_consent_status AS "consentStatus",
  operator_consent_suggestion AS "consentSuggestion",
  consent_requested_at AS "consentRequestedAt",
  consent_last_checked_at AS "consentLastCheckedAt",
  consent_expires_at AS "consentExpiresAt",
  state, intugine_trip_id AS "intugineTripId",
  carried_intugine_trip_id AS "carriedIntugineTripId", attempts, last_error AS "lastError",
  (start_payload IS NOT NULL) AS "startAttempted", consent_reused AS "consentReused", consent_stage AS "consentStage",
  end_reason AS "endReason", created_at AS "createdAt"`;

const LIVE = `state IN ('awaiting_consent', 'consented', 'active', 'paused')`;

/** SQL for tracking.sim_trips (see the SimTrips migration). */
export class SimTripRepository implements SimTripStore {
  constructor(private readonly dataSource: DataSource) {}

  async findLiveByTrip(tripId: string): Promise<SimTripRow | null> {
    const rows: SimTripRow[] = await this.dataSource.query(
      `SELECT ${COLUMNS} FROM tracking.sim_trips
       WHERE load_id = $1 AND state NOT IN ('ended', 'unsupported', 'failed')`,
      [tripId],
    );
    return rows[0] ?? null;
  }

  async findLatestByTrip(tripId: string): Promise<SimTripRow | null> {
    const rows: SimTripRow[] = await this.dataSource.query(
      `SELECT ${COLUMNS} FROM tracking.sim_trips WHERE load_id = $1
       ORDER BY created_at DESC LIMIT 1`,
      [tripId],
    );
    return rows[0] ?? null;
  }

  async insert(input: NewSimTrip): Promise<SimTripRow | null> {
    const reused = input.reusedConsent ?? false;
    const rows: SimTripRow[] = await this.dataSource.query(
      `INSERT INTO tracking.sim_trips
         (id, tenant_id, load_id, vehicle_id, driver_id, phone, consent_reused,
          state, operator_consent_status)
       VALUES ($1, $2, $3, $4, $5, $6, $7,
               CASE WHEN $7 THEN 'consented' ELSE 'awaiting_consent' END,
               CASE WHEN $7 THEN 'allowed' ELSE 'pending' END)
       ON CONFLICT (load_id) WHERE state NOT IN ('ended', 'unsupported', 'failed') DO NOTHING
       RETURNING ${COLUMNS}`,
      [
        randomUUID(),
        input.tenantId,
        input.tripId,
        input.vehicleId,
        input.driverId,
        input.phone,
        reused,
      ],
    );
    return rows[0] ?? null;
  }

  async handOver(
    row: SimTripRow,
    next: { phone: string; driverId: string | null; reusedConsent: boolean },
    now: Date,
  ): Promise<SimTripRow | null> {
    return this.dataSource.transaction(async (manager) => {
      // The old row must still be live; the live-row unique index then lets the new one in.
      const ended: Array<{ id: string }> = await manager.query(
        `WITH e AS (
           UPDATE tracking.sim_trips
           SET state = 'ended', ended_at = $2, end_reason = 'driver_changed',
               -- passed on to the new row: not this row's to close any more
               carried_intugine_trip_id = NULL, updated_at = now()
           WHERE id = $1 AND ${LIVE}
           RETURNING id)
         SELECT id FROM e`,
        [row.id, now],
      );
      if (ended.length === 0) return null;
      const rows: SimTripRow[] = await manager.query(
        `INSERT INTO tracking.sim_trips
           (id, tenant_id, load_id, vehicle_id, driver_id, phone, consent_reused,
            state, operator_consent_status, carried_intugine_trip_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7,
                 CASE WHEN $7 THEN 'consented' ELSE 'awaiting_consent' END,
                 CASE WHEN $7 THEN 'allowed' ELSE 'pending' END,
                 $8)
         RETURNING ${COLUMNS}`,
        [
          randomUUID(),
          row.tenantId,
          row.tripId,
          row.vehicleId,
          next.driverId,
          next.phone,
          next.reusedConsent,
          row.intugineTripId ?? row.carriedIntugineTripId,
        ],
      );
      return rows[0] ?? null;
    });
  }

  async finishedWithCarriedTrip(): Promise<SimTripRow[]> {
    return this.dataSource.query(
      `SELECT ${COLUMNS} FROM tracking.sim_trips
       WHERE carried_intugine_trip_id IS NOT NULL AND NOT (${LIVE})`,
    );
  }

  async clearCarried(id: string): Promise<void> {
    await this.dataSource.query(
      `UPDATE tracking.sim_trips SET carried_intugine_trip_id = NULL, updated_at = now()
       WHERE id = $1`,
      [id],
    );
  }

  async updateConsent(id: string, update: ConsentUpdate): Promise<void> {
    await this.dataSource.query(
      `UPDATE tracking.sim_trips SET
         state = $2,
         operator_consent_status = COALESCE($3, operator_consent_status),
         operator = COALESCE($4, operator),
         operator_consent_suggestion = COALESCE($5, operator_consent_suggestion),
         consent_last_checked_at = $6,
         consent_requested_at = COALESCE(consent_requested_at, $7),
         consent_expires_at = COALESCE($8, consent_expires_at),
         end_reason = COALESCE($9, end_reason),
         ended_at = CASE WHEN $2 IN ('unsupported', 'failed') THEN $6 ELSE ended_at END,
         attempts = CASE WHEN $10::text IS NULL THEN 0 ELSE attempts + 1 END,
         last_error = $10,
         updated_at = now()
       WHERE id = $1`,
      [
        id,
        update.state,
        update.consentStatus ?? null,
        update.operator ?? null,
        update.consentSuggestion ?? null,
        update.checkedAt,
        update.requestedAt ?? null,
        update.expiresAt ?? null,
        update.endReason ?? null,
        update.error ?? null,
      ],
    );
  }

  async setConsentStage(id: string, stage: number): Promise<void> {
    await this.dataSource.query(
      `UPDATE tracking.sim_trips SET consent_stage = GREATEST(consent_stage, $2), updated_at = now()
       WHERE id = $1`,
      [id, stage],
    );
  }

  async awaitingConsentDue(now: Date, intervalMs: number, limit: number): Promise<SimTripRow[]> {
    return this.dataSource.query(
      `SELECT ${COLUMNS} FROM tracking.sim_trips
       WHERE state = 'awaiting_consent'
         -- a new row's first check may still be in flight (memo acceptance): not asked twice
         AND ((consent_last_checked_at IS NULL
               AND created_at <= now() - interval '3 minutes')
              -- asked once so far: one early re-check (FIRST_RECHECK_MS), then every interval
              OR (consent_last_checked_at = consent_requested_at
                  AND consent_last_checked_at <= $1::timestamptz - make_interval(secs => $4))
              OR consent_last_checked_at <= $1::timestamptz - make_interval(secs => $2))
       ORDER BY consent_last_checked_at NULLS FIRST
       LIMIT $3`,
      [now, intervalMs / 1000, limit, FIRST_RECHECK_MS / 1000],
    );
  }

  async liveRows(): Promise<SimTripRow[]> {
    return this.dataSource.query(`SELECT ${COLUMNS} FROM tracking.sim_trips WHERE ${LIVE}`);
  }

  async activeDue(now: Date, intervalMs: number, limit: number): Promise<SimTripRow[]> {
    return this.dataSource.query(
      `SELECT ${COLUMNS} FROM tracking.sim_trips
       WHERE state = 'active' AND intugine_trip_id IS NOT NULL
         AND (last_polled_at IS NULL
              OR last_polled_at <= $1::timestamptz - make_interval(secs => $2))
       ORDER BY last_polled_at NULLS FIRST
       LIMIT $3`,
      [now, intervalMs / 1000, limit],
    );
  }

  async markPolled(
    id: string,
    now: Date,
    result: { lastPointAt?: Date; error?: string },
  ): Promise<void> {
    await this.dataSource.query(
      `UPDATE tracking.sim_trips
       SET last_polled_at = $2,
           last_point_at = GREATEST(last_point_at, $3::timestamptz),
           last_error = $4,
           updated_at = now()
       WHERE id = $1`,
      [id, now, result.lastPointAt ?? null, result.error?.slice(0, 500) ?? null],
    );
  }

  async loadsWithFinishedConsent(
    loads: Array<{ id: string; phone: string | null }>,
  ): Promise<Set<string>> {
    const withPhone = loads.filter((l): l is { id: string; phone: string } => !!l.phone);
    if (withPhone.length === 0) return new Set();
    const rows: Array<{ load_id: string }> = await this.dataSource.query(
      `SELECT DISTINCT s.load_id FROM tracking.sim_trips s
       JOIN unnest($1::uuid[], $2::text[]) AS l(load_id, phone)
         ON l.load_id = s.load_id AND l.phone = s.phone
       WHERE s.state IN ('unsupported', 'failed')`,
      [withPhone.map((l) => l.id), withPhone.map((l) => l.phone)],
    );
    return new Set(rows.map((r) => r.load_id));
  }

  async activeByPhone(phone: string, exceptTripId: string): Promise<SimTripRow | null> {
    const rows: SimTripRow[] = await this.dataSource.query(
      `SELECT ${COLUMNS} FROM tracking.sim_trips
       WHERE phone = $1 AND load_id <> $2 AND state = 'active' LIMIT 1`,
      [phone, exceptTripId],
    );
    return rows[0] ?? null;
  }

  async markStarting(id: string, payload: unknown): Promise<void> {
    await this.dataSource.query(
      `UPDATE tracking.sim_trips SET start_payload = $2, updated_at = now() WHERE id = $1`,
      [id, JSON.stringify(payload)],
    );
  }

  async markStarted(row: SimTripRow, intugineTripId: string, now: Date): Promise<void> {
    await this.dataSource.query(
      `UPDATE tracking.sim_trips
       SET state = 'active', intugine_trip_id = $2, started_at = $3,
           carried_intugine_trip_id = NULL, attempts = 0, last_error = NULL, updated_at = now()
       WHERE id = $1`,
      [row.id, intugineTripId, now],
    );
  }

  async recordError(id: string, message: string): Promise<void> {
    await this.dataSource.query(
      `UPDATE tracking.sim_trips
       SET attempts = attempts + 1, last_error = $2, updated_at = now() WHERE id = $1`,
      [id, message.slice(0, 500)],
    );
  }

  async markEnded(row: SimTripRow, end: Parameters<SimTripStore['markEnded']>[1]): Promise<void> {
    await this.dataSource.query(
      `UPDATE tracking.sim_trips
       SET state = $2, ended_at = $3, end_reason = $4, updated_at = now() WHERE id = $1`,
      [row.id, end.state, end.now, end.reason],
    );
  }
}
