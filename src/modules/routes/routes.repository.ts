import { randomUUID } from 'crypto';
import { DataSource, In } from 'typeorm';
import { MainDataRepository } from '../main-data';
import { TrackingTripEntity, RUNNING_TRIP_STATUSES } from '../tracking-api/trip.entity';
import type { TimeProfile } from './route-time';
import { IN_TRANSIT_STATUS } from '../trips';
import type { PointSource } from '../points';

export interface TripNeedingRoute {
  id: string;
  tenant_id: string;
  promised_delivery_at: Date | null;
  route_attempts: number;
  /** Master place id — also the geocode cache key. Null for a typed-in address (not cached). */
  origin_id: string | null;
  origin_lat: number | null;
  origin_lng: number | null;
  /** For geocoding a typed-in origin (created trips); null for load trips. */
  origin_address: string | null;
  destination_id: string | null;
  destination_lat: number | null;
  destination_lng: number | null;
  destination_address: string | null;
  /** A load trip's current loading and unloading point, saved on the route (see
   *  resetMovedStops); null for created trips. */
  loading_point_id: string | null;
  delivery_point_id: string | null;
}

/** A load on the road whose unloading point changed: routed on from its latest point. */
export interface TripWithMovedDrop {
  id: string;
  from: { lat: number; lng: number };
  promised_delivery_at: Date | null;
  loading_point_id: string | null;
  delivery_point_id: string;
  destination_lat: number | null;
  destination_lng: number | null;
  destination_address: string | null;
}

export interface TripRouteRow {
  id: string;
  trip_id: string;
  version: number;
  kind: 'planned' | 'approved_alternate';
  polyline: string;
  distance_m: number;
  duration_s: number | null;
  /** Cumulative [metres, seconds] from the provider's steps; null for ops polylines / old rows. */
  time_profile?: TimeProfile | null;
  promised_at: Date | null;
  created_at: Date;
}

export interface InTransitTrip {
  id: string;
  tenant_id: string;
  vehicle_id: string;
  tracking_started_at: Date | null;
  /** When the load went in transit (left the plant): fixes before it are not progress. */
  in_transit_at: Date | null;
  promised_delivery_at: Date | null;
}

/** A stored fix of a trip, for rebuilding its progress along a route. */
export interface TripProgressPoint {
  t: number;
  lat: number;
  lng: number;
  source: PointSource;
}

/** Most fixes replayed when a trip's progress is rebuilt (a week of SIM fixes is ~500). */
const PROGRESS_POINTS_LIMIT = 5_000;

export interface TripNeedingApproach {
  id: string;
  loadingPointId: string;
  origin: { lat: number; lng: number };
  destination: { lat: number; lng: number };
}

export interface ApproachRouteRow {
  trip_id: string;
  polyline: string | null;
  distance_m: number | null;
  duration_s: number | null;
}

const MAX_BACKOFF_MIN = 360;
/** The drive to the plant — after loading, a first point no longer starts an approach. */
const APPROACH_STATUSES: readonly string[] = [
  'truck_assigned',
  'in_transit_loading',
  'reached_loading',
];
const APPROACH_TABLE = 'tracking.trip_approach_routes';

export class RoutesRepository {
  private readonly mainData: MainDataRepository;

  constructor(private readonly dataSource: DataSource) {
    this.mainData = new MainDataRepository(dataSource);
  }

  /**
   * Active trips with no route yet, whose last planning attempt is older than their back-off —
   * load trips (the main backend's loads, places from main) and trips created from the tracking
   * screen (tracking.trips: a picked master place, or a typed address to geocode).
   */
  async tripsNeedingRoute(limit: number): Promise<TripNeedingRoute[]> {
    const [active, created] = await Promise.all([
      this.mainData.activeLoads(),
      this.dataSource
        .getRepository(TrackingTripEntity)
        .find({ where: { status: In([...RUNNING_TRIP_STATUSES]) } }),
    ]);
    const candidates = [
      ...active.map((load) => ({ id: load.id, startedAt: load.startedAt, load, created: null })),
      ...created.map((trip) => ({
        id: trip.id,
        startedAt: trip.createdAt,
        load: null,
        created: trip,
      })),
    ];
    if (candidates.length === 0) return [];
    const ids = candidates.map((c) => c.id);
    const [routed, statuses] = await Promise.all([
      this.dataSource.query(
        `SELECT DISTINCT trip_id FROM tracking.trip_routes WHERE trip_id = ANY($1::uuid[])`,
        [ids],
      ),
      this.dataSource.query(
        `SELECT trip_id, attempts, checked_at FROM tracking.trip_route_status WHERE trip_id = ANY($1::uuid[])`,
        [ids],
      ),
    ]);
    const hasRoute = new Set(routed.map((r: { trip_id: string }) => r.trip_id));
    const status = new Map<string, { attempts: number; checked_at: Date }>(
      statuses.map((r: { trip_id: string; attempts: number; checked_at: Date }) => [r.trip_id, r]),
    );
    const now = Date.now();
    const due = candidates
      .filter((c) => {
        if (hasRoute.has(c.id)) return false;
        const st = status.get(c.id);
        if (!st) return true;
        const backoffMin = Math.min(MAX_BACKOFF_MIN, 5 * 2 ** st.attempts);
        return now - new Date(st.checked_at).getTime() > backoffMin * 60_000;
      })
      .sort((a, b) => (a.startedAt?.getTime() ?? Infinity) - (b.startedAt?.getTime() ?? Infinity))
      .slice(0, limit);

    // Master ids by table: a load's loading/delivery point, or a created trip's picked place.
    const loadingIds: string[] = [];
    const deliveryIds: string[] = [];
    for (const { load, created: trip } of due) {
      if (load?.loadingPointId) loadingIds.push(load.loadingPointId);
      if (load?.deliveryPointId) deliveryIds.push(load.deliveryPointId);
      for (const [kind, ref] of trip
        ? [
            [trip.originKind, trip.originRefId],
            [trip.destinationKind, trip.destinationRefId],
          ]
        : []) {
        if (!ref) continue;
        if (kind === 'loading_point') loadingIds.push(ref);
        if (kind === 'customer_address') deliveryIds.push(ref);
      }
    }
    const places = await this.mainData.places(loadingIds, deliveryIds);
    const addressOf = (name: string | null | undefined, address: string | null | undefined) =>
      [name, address].filter(Boolean).join(', ') || null;

    return due.map(({ id, load, created: trip }) => {
      const originRef = load ? load.loadingPointId : trip!.originRefId;
      const destinationRef = load ? load.deliveryPointId : trip!.destinationRefId;
      const origin = originRef ? places.get(originRef) : undefined;
      const destination = destinationRef ? places.get(destinationRef) : undefined;
      return {
        id,
        tenant_id: load ? load.tenantId : trip!.tenantId,
        promised_delivery_at: load
          ? load.promisedDeliveryAt
          : trip!.deliveryMode === 'appointment'
            ? trip!.appointmentTo
            : trip!.deliveryReportingAt,
        route_attempts: status.get(id)?.attempts ?? 0,
        origin_id: origin?.id ?? null,
        origin_lat: origin?.lat ?? null,
        origin_lng: origin?.lng ?? null,
        origin_address: trip ? addressOf(trip.originName, trip.originAddress) : null,
        destination_id: destination?.id ?? null,
        destination_lat: destination?.lat ?? null,
        destination_lng: destination?.lng ?? null,
        destination_address: destination
          ? addressOf(destination.name, destination.address)
          : trip
            ? addressOf(trip.destinationName, trip.destinationAddress)
            : null,
        loading_point_id: load ? load.loadingPointId : null,
        delivery_point_id: load ? load.deliveryPointId : null,
      };
    });
  }

  /**
   * Catches active loads whose loading or unloading point changed after their route was planned
   * (main's Edit load / load page; a point is changeable until the truck reaches it):
   *  - a new pickup, or a new drop before the truck has left the plant: the trip's whole route
   *    history goes (an approved alternate was drawn for the old stop too) with its planning
   *    status (no back-off), so the planner plans it again from scratch; a stale approach leg goes;
   *  - a new drop once the truck is on the road: the history stays (where it drove is still "on
   *    route") and the trip is returned to be routed on from its latest point to the new drop.
   * Routes saved without the stops (created trips, rows from before) are left alone.
   */
  async resetMovedStops(): Promise<{ reset: string[]; dropMoved: TripWithMovedDrop[] }> {
    const loads = await this.mainData.activeLoads();
    if (loads.length === 0) return { reset: [], dropMoved: [] };
    const params = [
      loads.map((l) => l.id),
      loads.map((l) => l.loadingPointId),
      loads.map((l) => l.deliveryPointId),
    ];
    const current = `unnest($1::uuid[], $2::uuid[], $3::uuid[]) AS c(trip_id, pickup_id, drop_id)`;
    const { reset, dropMovedIds } = await this.dataSource.transaction(async (manager) => {
      const stale: Array<{ trip_id: string; pickup_moved: boolean; drop_moved: boolean }> =
        await manager.query(
          `SELECT c.trip_id,
                  EXISTS (SELECT 1 FROM tracking.trip_routes r
                          WHERE r.trip_id = c.trip_id AND r.loading_point_id IS NOT NULL
                            AND c.pickup_id IS NOT NULL AND r.loading_point_id <> c.pickup_id)
                    AS pickup_moved,
                  COALESCE(n.delivery_point_id <> c.drop_id, false) AS drop_moved
           FROM ${current}
           LEFT JOIN LATERAL (
             SELECT r.delivery_point_id FROM tracking.trip_routes r
             WHERE r.trip_id = c.trip_id ORDER BY r.version DESC LIMIT 1
           ) n ON true`,
          params,
        );
      // Left the plant: in transit to the drop (or past it), by stage or by its timestamp.
      const onRoad = new Set(
        loads
          .filter((l) => l.status === IN_TRANSIT_STATUS || l.milestones.inTransitAt)
          .map((l) => l.id),
      );
      const reset = stale
        .filter((r) => r.pickup_moved || (r.drop_moved && !onRoad.has(r.trip_id)))
        .map((r) => r.trip_id);
      if (reset.length > 0) {
        await manager.query(`DELETE FROM tracking.trip_routes WHERE trip_id = ANY($1::uuid[])`, [
          reset,
        ]);
        await manager.query(
          `DELETE FROM tracking.trip_route_status WHERE trip_id = ANY($1::uuid[])`,
          [reset],
        );
      }
      await manager.query(
        `DELETE FROM ${APPROACH_TABLE} a USING ${current}
         WHERE a.trip_id = c.trip_id AND a.loading_point_id IS NOT NULL
           AND c.pickup_id IS NOT NULL AND a.loading_point_id <> c.pickup_id`,
        params,
      );
      const dropMovedIds = stale
        .filter((r) => r.drop_moved && !r.pickup_moved && onRoad.has(r.trip_id))
        .map((r) => r.trip_id);
      return { reset, dropMovedIds };
    });
    if (dropMovedIds.length === 0) return { reset, dropMoved: [] };

    const moved = loads.filter((l) => dropMovedIds.includes(l.id));
    const places = await this.mainData.places(
      [],
      moved.map((l) => l.deliveryPointId!),
    );
    const dropMoved: TripWithMovedDrop[] = [];
    for (const load of moved) {
      const last = await this.dataSource
        .createQueryBuilder()
        .select(['p.lat AS lat', 'p.lng AS lng'])
        .from('tracking.location_points', 'p')
        .where('p.trip_id = :tripId', { tripId: load.id })
        .orderBy('p.recorded_at', 'DESC')
        .limit(1)
        .getRawOne<{ lat: number; lng: number }>();
      const drop = places.get(load.deliveryPointId!);
      if (!last || !drop) continue; // routed again on a later run, once both are known
      dropMoved.push({
        id: load.id,
        from: { lat: Number(last.lat), lng: Number(last.lng) },
        promised_delivery_at: load.promisedDeliveryAt,
        loading_point_id: load.loadingPointId,
        delivery_point_id: drop.id,
        destination_lat: drop.lat,
        destination_lng: drop.lng,
        destination_address: [drop.name, drop.address].filter(Boolean).join(', ') || null,
      });
    }
    return { reset, dropMoved };
  }

  /**
   * Trips still heading to the plant with no approach leg yet, with the first point the
   * truck was tracked at (origin) and the loading point (destination). Trips with no tracked
   * point yet are left for a later run.
   */
  async tripsNeedingApproach(limit: number): Promise<TripNeedingApproach[]> {
    const active = await this.mainData.activeLoads();
    if (active.length === 0) return [];
    const ids = active.map((l) => l.id);

    const done = await this.dataSource
      .createQueryBuilder()
      .select('a.trip_id', 'trip_id')
      .from(APPROACH_TABLE, 'a')
      .where('a.trip_id IN (:...ids)', { ids })
      .getRawMany<{ trip_id: string }>();
    const hasApproach = new Set(done.map((r) => r.trip_id));
    // Only while the truck is still on its way to the plant: its first point as soon as the truck
    // is assigned, independent of whether the loading → delivery route is planned yet.
    const pending = active
      .filter(
        (l) => APPROACH_STATUSES.includes(l.status) && !hasApproach.has(l.id) && l.loadingPointId,
      )
      .slice(0, limit);
    if (pending.length === 0) return [];

    const places = await this.mainData.places(
      pending.map((l) => l.loadingPointId).filter((x): x is string => !!x),
      [],
    );
    const result: TripNeedingApproach[] = [];
    for (const load of pending) {
      const loading = load.loadingPointId ? places.get(load.loadingPointId) : undefined;
      if (!loading || loading.lat === null || loading.lng === null) continue;
      const first = await this.dataSource
        .createQueryBuilder()
        .select(['p.lat AS lat', 'p.lng AS lng'])
        .from('tracking.location_points', 'p')
        .where('p.trip_id = :tripId', { tripId: load.id })
        .orderBy('p.recorded_at', 'ASC')
        .limit(1)
        .getRawOne<{ lat: number; lng: number }>();
      if (!first) continue;
      result.push({
        id: load.id,
        loadingPointId: loading.id,
        origin: { lat: Number(first.lat), lng: Number(first.lng) },
        destination: { lat: loading.lat, lng: loading.lng },
      });
    }
    return result;
  }

  /** Drawn approach legs (first tracked point → loading point) of many trips, by trip id. */
  async approachRoutes(tripIds: string[]): Promise<Map<string, ApproachRouteRow>> {
    if (tripIds.length === 0) return new Map();
    const rows: ApproachRouteRow[] = await this.dataSource.query(
      `SELECT trip_id, polyline, distance_m, duration_s FROM ${APPROACH_TABLE}
       WHERE trip_id = ANY($1::uuid[]) AND polyline IS NOT NULL`,
      [tripIds],
    );
    return new Map(rows.map((row) => [row.trip_id, row]));
  }

  async saveApproachRoute(input: {
    tripId: string;
    loadingPointId?: string | null;
    origin: { lat: number; lng: number };
    route: { polyline: string; distanceM: number; durationS: number | null } | null;
    provider: string | null;
  }): Promise<void> {
    await this.dataSource
      .createQueryBuilder()
      .insert()
      .into(APPROACH_TABLE, [
        'trip_id',
        'origin_lat',
        'origin_lng',
        'polyline',
        'distance_m',
        'duration_s',
        'provider',
        'loading_point_id',
      ])
      .values({
        trip_id: input.tripId,
        origin_lat: input.origin.lat,
        origin_lng: input.origin.lng,
        polyline: input.route?.polyline ?? null,
        distance_m: input.route?.distanceM ?? null,
        duration_s: input.route?.durationS ?? null,
        provider: input.route ? input.provider : null,
        loading_point_id: input.loadingPointId ?? null,
      })
      .orIgnore()
      .execute();
  }

  async setRouteStatus(tripId: string, status: string, attempted: boolean): Promise<void> {
    await this.dataSource.query(
      `INSERT INTO tracking.trip_route_status (trip_id, status, attempts, checked_at)
       VALUES ($1, $2, CASE WHEN $3 THEN 1 ELSE 0 END, now())
       ON CONFLICT (trip_id) DO UPDATE
         SET status = EXCLUDED.status, checked_at = now(),
             attempts = tracking.trip_route_status.attempts + CASE WHEN $3 THEN 1 ELSE 0 END`,
      [tripId, status, attempted],
    );
  }

  /** Delivery-point coordinates are tracking's own cache (main stores only the address). */
  async saveGeocode(placeId: string, lat: number, lng: number, source: string): Promise<void> {
    await this.dataSource.query(
      `INSERT INTO tracking.place_geocodes (place_id, lat, lng, source) VALUES ($1, $2, $3, $4)
       ON CONFLICT (place_id) DO NOTHING`,
      [placeId, lat, lng, source],
    );
  }

  /** Appends a route version. */
  async insertRoute(input: {
    tripId: string;
    kind: 'planned' | 'approved_alternate';
    polyline: string;
    distanceM: number;
    durationS: number | null;
    timeProfile?: TimeProfile | null;
    provider: string;
    promisedAt: Date | null;
    createdBy: string | null;
    /** The load's loading / unloading point the route was planned for (load trips). */
    loadingPointId?: string | null;
    deliveryPointId?: string | null;
  }): Promise<TripRouteRow> {
    const rows: TripRouteRow[] = await this.dataSource.query(
      `INSERT INTO tracking.trip_routes
         (id, trip_id, version, kind, polyline, distance_m, duration_s, provider, promised_at, created_by,
          time_profile, loading_point_id, delivery_point_id)
       VALUES ($1, $2,
               COALESCE((SELECT max(version) FROM tracking.trip_routes WHERE trip_id = $2), 0) + 1,
               $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12)
       RETURNING id, trip_id, version, kind, polyline, distance_m, duration_s, time_profile,
                 promised_at, created_at`,
      [
        randomUUID(),
        input.tripId,
        input.kind,
        input.polyline,
        input.distanceM,
        input.durationS,
        input.provider,
        input.promisedAt,
        input.createdBy,
        input.timeProfile ? JSON.stringify(input.timeProfile) : null,
        input.loadingPointId ?? null,
        input.deliveryPointId ?? null,
      ],
    );
    return rows[0];
  }

  routesFor(tripIds: string[]): Promise<TripRouteRow[]> {
    if (tripIds.length === 0) return Promise.resolve([]);
    return this.dataSource.query(
      `SELECT id, trip_id, version, kind, polyline, distance_m, duration_s, time_profile,
              promised_at, created_at
       FROM tracking.trip_routes WHERE trip_id = ANY($1::uuid[]) ORDER BY trip_id, version`,
      [tripIds],
    );
  }

  /** Trips the DELAY rule evaluates: load in transit, with a vehicle and a planned route. */
  async inTransitTripsWithRoute(): Promise<InTransitTrip[]> {
    const loads = (await this.mainData.loadsByStatus(null, [IN_TRANSIT_STATUS], 50_000)).filter(
      (l) => l.vehicleId,
    );
    if (loads.length === 0) return [];
    const routed: Array<{ trip_id: string }> = await this.dataSource.query(
      `SELECT DISTINCT trip_id FROM tracking.trip_routes WHERE trip_id = ANY($1::uuid[])`,
      [loads.map((l) => l.id)],
    );
    const hasRoute = new Set(routed.map((r) => r.trip_id));
    return loads
      .filter((l) => hasRoute.has(l.id))
      .map((l) => ({
        id: l.id,
        tenant_id: l.tenantId,
        vehicle_id: l.vehicleId!,
        tracking_started_at: l.startedAt,
        in_transit_at: l.milestones.inTransitAt ? new Date(l.milestones.inTransitAt) : null,
        promised_delivery_at: l.promisedDeliveryAt,
      }));
  }

  /** The trip's latest stored fixes from `since` on, oldest first (only accepted ones live here). */
  async tripProgressPoints(tripId: string, since: Date | null): Promise<TripProgressPoint[]> {
    const query = this.dataSource
      .createQueryBuilder()
      .select([
        'p.recorded_at AS recorded_at',
        'p.lat AS lat',
        'p.lng AS lng',
        'p.source AS source',
      ])
      .from('tracking.location_points', 'p')
      .where('p.trip_id = :tripId', { tripId })
      .orderBy('p.recorded_at', 'DESC')
      .limit(PROGRESS_POINTS_LIMIT);
    if (since) query.andWhere('p.recorded_at >= :since', { since });
    const rows = await query.getRawMany<{
      recorded_at: Date;
      lat: number;
      lng: number;
      source: PointSource;
    }>();
    return rows.reverse().map((row) => ({
      t: new Date(row.recorded_at).getTime(),
      lat: Number(row.lat),
      lng: Number(row.lng),
      source: row.source,
    }));
  }
}
