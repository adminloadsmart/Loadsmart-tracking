import { randomUUID } from 'crypto';
import type Redis from 'ioredis';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  drainPointStreams,
  infraAvailable,
  silentLogger,
  testDataSource,
  testRedis,
  truncateTrackingTables,
} from '../../__tests__/support/infra';
import { createApp } from '../../app';
import { buildContainer } from '../../composition-root';
import { allPointStreamKeys } from '../../streams/partitioner';
import { createPointsModule, NormalizedPoint } from '../points';
import { createRulesModule } from '../rules';
import { seedLoad } from '../../__tests__/support/main-schema';
import { MainDataRepository } from '../main-data';
import { createTripsModule } from '../trips';
import type { Geocoder, RouteProvider } from './google.client';
import { encodePolyline } from './route-geometry';
import { createRoutesModule } from './index';
import { RedisSimEtas } from '../ingest-sim/sim-eta';

const available = await infraAvailable();
const SECRET = 'integration-test-secret-integration-test';
const PARTITIONS = 4;
const TENANT = '11111111-1111-4111-8111-111111111111';

// A straight ~111 km road north from the plant (28.6, 77.2) to the drop (29.6, 77.2).
const ROAD = Array.from({ length: 101 }, (_, i) => ({
  lat: Number((28.6 + i * 0.01).toFixed(5)),
  lng: 77.2,
}));
const M = 1 / 111_195;
const E = 1 / (111_195 * Math.cos((28.9 * Math.PI) / 180));

const fixtureProvider: RouteProvider = {
  name: 'fixture',
  computeRoute: async () => ({
    polyline: encodePolyline(ROAD),
    distanceM: 111_195,
    durationS: 7200,
    // Google's steps: a slow first 20 km (town), then highway.
    timeProfile: [
      [0, 0],
      [20_000, 2400],
      [111_195, 7200],
    ],
  }),
};
const geocoded: string[] = [];
const fixtureGeocoder: Geocoder = {
  name: 'fixture-geocoder',
  geocode: async (address) => {
    geocoded.push(address);
    return ROAD[ROAD.length - 1];
  },
};

describe.skipIf(!available)('routes, DELAY-GPS and DEV-GPS end to end (fixture Google)', () => {
  let ds: DataSource;
  let redis: Redis;
  let routes: ReturnType<typeof createRoutesModule>;
  let rules: ReturnType<typeof createRulesModule>;
  let trips: ReturnType<typeof createTripsModule>;
  let points: ReturnType<typeof createPointsModule>;
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    ds = await testDataSource();
    redis = testRedis();
    trips = createTripsModule(ds, redis, silentLogger);
    routes = createRoutesModule({
      dataSource: ds,
      redis,
      logger: silentLogger,
      provider: fixtureProvider,
      geocoder: fixtureGeocoder,
    });
    rules = createRulesModule({
      dataSource: ds,
      redis,
      activeTrips: trips.activeTrips,
      logger: silentLogger,
      routes,
    });
    points = createPointsModule(
      ds,
      redis,
      { partitions: PARTITIONS, maxLen: 10_000 },
      {},
      undefined,
      rules.hook,
    );
    app = createApp(
      buildContainer({
        dataSource: ds,
        redis,
        mainRedis: redis,
        jwtSecret: SECRET,
        logger: silentLogger,
        routeProvider: fixtureProvider,
      }),
    );
  });
  beforeEach(async () => {
    await redis.flushdb();
    await truncateTrackingTables(ds);
    geocoded.length = 0;
  });
  afterAll(async () => {
    await redis.quit();
  });

  const token = (overrides: object = {}) =>
    jwt.sign(
      {
        id: randomUUID(),
        tenantId: TENANT,
        role: 'dispatch',
        permissions: [],
        portal: 'organization',
        purpose: 'access',
        ...overrides,
      },
      SECRET,
      { algorithm: 'HS256', expiresIn: 900 },
    );

  /** A load in the main tables (plant with coordinates, drop with an address only). */
  async function setup(promisedInMin: number, startedMinAgo: number, status?: string) {
    const seeded = await seedLoad(ds, {
      tenantId: TENANT,
      code: 'LOAD-RT',
      ...(status ? { status } : {}),
      registrationNumber: 'UK07AB0001',
      startedAt: new Date(Date.now() - startedMinAgo * 60_000),
      origin: { lat: 28.6, lng: 77.2 },
      destination: {
        location: 'ACME DC',
        address: 'NH-58',
        city: 'Roorkee',
        state: 'UK',
        pinCode: '247667',
      },
    });
    await trips.watcher.poll();
    return {
      tripId: seeded.loadId,
      vehicleId: seeded.vehicleId!,
      drop: seeded.deliveryPointId,
      promisedInMin,
    };
  }

  /**
   * Main stores a promised delivery DATE (end of day); these scenarios need a promise minutes
   * away, so set it on the planned route — the same override an ops approval makes.
   */
  async function promise(tripId: string, inMin: number) {
    await ds.query(`UPDATE tracking.trip_routes SET promised_at = $2 WHERE trip_id = $1`, [
      tripId,
      new Date(Date.now() + inMin * 60_000),
    ]);
    routes.store.invalidate(tripId);
  }

  async function feed(
    trip: { tripId: string; vehicleId: string },
    fixes: Array<{ minAgo: number; alongM: number; offM?: number; speed?: number }>,
    source: NormalizedPoint['source'] = 'driver_app',
  ) {
    const batch: NormalizedPoint[] = fixes.map((f) => ({
      tenantId: TENANT,
      vehicleId: trip.vehicleId,
      tripId: trip.tripId,
      source,
      sourceRef: 'd1',
      recordedAt: new Date(Date.now() - f.minAgo * 60_000).toISOString(),
      receivedAt: new Date().toISOString(),
      lat: Number((28.6 + f.alongM * M).toFixed(6)),
      lng: Number((77.2 + (f.offM ?? 0) * E).toFixed(6)),
      speedKmh: f.speed ?? 40,
      heading: 0,
      accuracyM: 5,
      flags: null,
    }));
    await points.publisher.publish(batch);
    await drainPointStreams(redis, allPointStreamKeys(PARTITIONS), (s, e) =>
      points.processing.handleBatch(s, e),
    );
  }

  it('plans once (geocoding the drop), projects the ETA, and raises DELAY after 2 evaluations', async () => {
    // Promised in 60 min, but 3 h in the truck has only done 30 km at ~10 km/h → badly late soon.
    const trip = await setup(60, 180);
    expect(await routes.planner.planPending()).toBe(1);
    await promise(trip.tripId, trip.promisedInMin);
    expect(geocoded).toEqual(['ACME DC, NH-58, Roorkee, UK, 247667']);
    expect(await routes.planner.planPending()).toBe(0); // planned once
    const [status] = await ds.query(
      `SELECT status FROM tracking.trip_route_status WHERE trip_id = $1`,
      [trip.tripId],
    );
    expect(status.status).toBe('ok');
    const [stored] = await ds.query(
      `SELECT time_profile FROM tracking.trip_routes WHERE trip_id = $1`,
      [trip.tripId],
    );
    expect(stored.time_profile).toEqual([
      [0, 0],
      [20_000, 2400],
      [111_195, 7200],
    ]);

    // Fixes every 5 min over the last 3 h: 0 → 30 km along the road.
    await feed(
      trip,
      Array.from({ length: 37 }, (_, i) => ({ minAgo: 180 - i * 5, alongM: i * 833 })),
    );
    // Every 50 km threshold not reached → planned speed; first evaluation, no alert yet (needs 2).
    await rules.tick(Date.now());
    expect(
      await ds.query(`SELECT count(*)::int AS n FROM tracking.alerts WHERE rule_id = 'DELAY-GPS'`),
    ).toEqual([{ n: 0 }]);
    const tripView = await request(app)
      .get(`/v1/trips/${trip.tripId}`)
      .set('Authorization', `Bearer ${token()}`);
    expect(tripView.body.data).toMatchObject({
      routeStatus: 'ok',
      eta: { stale: false, basis: 'blended' },
    });
    expect(tripView.body.data.eta.remainingKm).toBeCloseTo(81, 0);
    expect(tripView.body.data.eta.projectedDelayMin).toBeGreaterThan(60);

    await rules.tick(Date.now() + 16 * 60_000); // second evaluation 15+ min later
    const [alert] = await ds.query(
      `SELECT severity, status FROM tracking.alerts WHERE rule_id = 'DELAY-GPS'`,
    );
    expect(alert).toMatchObject({ status: 'open' });
    expect(['warning', 'critical']).toContain(alert.severity);
  });

  it("plans again from the new plant when the load's loading point is changed", async () => {
    const seeded = await seedLoad(ds, {
      tenantId: TENANT,
      code: 'LOAD-MOVED',
      status: 'truck_assigned',
      registrationNumber: 'UK07AB0002',
      startedAt: new Date(Date.now() - 10 * 60_000),
      origin: { lat: 28.6, lng: 77.2 },
      destination: {
        location: 'ACME DC',
        address: 'NH-58',
        city: 'Roorkee',
        state: 'UK',
        pinCode: '247667',
      },
    });
    await trips.watcher.poll();
    expect(await routes.planner.planPending()).toBe(1);
    const routed = () =>
      ds.query(
        `SELECT version, loading_point_id FROM tracking.trip_routes WHERE trip_id = $1 ORDER BY version`,
        [seeded.loadId],
      );
    expect(await routed()).toEqual([{ version: 1, loading_point_id: seeded.loadingPointId }]);

    // The shipper picks another plant on the load page (main: PATCH /loads/:id/loading-point).
    const newPoint = randomUUID();
    await ds.query(
      `INSERT INTO masters.loading_points (id, tenant_id, title, address_line_1, city, state, pin_code, latitude, longitude)
       VALUES ($1, $2, 'Plant 2', 'Plot 9', 'Delhi', 'DL', '110002', 28.7, 77.3)`,
      [newPoint, TENANT],
    );
    await ds.query(
      `UPDATE loads.loads SET loading_point_id = $2, updated_at = now() WHERE id = $1`,
      [seeded.loadId, newPoint],
    );

    // Tracking reads the load's own point (trip view, geofence matching) ...
    const mainData = new MainDataRepository(ds);
    expect((await mainData.load(null, seeded.loadId))?.loadingPointId).toBe(newPoint);
    expect(
      (await mainData.tripPoints([seeded.loadId])).get(seeded.loadId)?.pickupLoadingPointId,
    ).toBe(newPoint);
    // ... and plans the route again from it, once.
    expect(await routes.planner.planPending()).toBe(1);
    expect(await routed()).toEqual([{ version: 1, loading_point_id: newPoint }]);
    expect(await routes.planner.planPending()).toBe(0);
  });

  it('follows a changed unloading point: re-plans before the plant, routes on once on the road', async () => {
    const newDrop = async () => {
      const id = randomUUID();
      await ds.query(
        `INSERT INTO customers.customer_delivery_points
           (id, tenant_id, customer_id, location, address_line_1, city, state, pin_code, latitude, longitude)
         SELECT $1, tenant_id, customer_id, 'Haridwar DC', 'SIDCUL', 'Haridwar', 'UK', '249403', 29.9, 78.1
         FROM customers.customer_delivery_points LIMIT 1`,
        [id],
      );
      return id;
    };
    const moveDrop = async (loadId: string, dropId: string) => {
      await ds.query(
        `UPDATE loads.requisitions r SET customer_delivery_point_id = $2
         FROM loads.loads l WHERE l.id = $1 AND r.id = l.requisition_id`,
        [loadId, dropId],
      );
      await ds.query(`UPDATE loads.loads SET updated_at = now() WHERE id = $1`, [loadId]);
    };
    const routed = (tripId: string) =>
      ds.query(
        `SELECT version, delivery_point_id FROM tracking.trip_routes WHERE trip_id = $1 ORDER BY version`,
        [tripId],
      );

    // Before the truck leaves the plant: planned again from scratch.
    const atPlant = await setup(600, 30, 'truck_assigned');
    expect(await routes.planner.planPending()).toBe(1);
    expect(await routed(atPlant.tripId)).toEqual([{ version: 1, delivery_point_id: atPlant.drop }]);
    const drop1 = await newDrop();
    await moveDrop(atPlant.tripId, drop1);
    expect(await routes.planner.planPending()).toBe(1);
    expect(await routed(atPlant.tripId)).toEqual([{ version: 1, delivery_point_id: drop1 }]);
    await truncateTrackingTables(ds);

    // On the road: the planned route stays and a new version runs from the latest point.
    const onRoad = await setup(600, 60);
    expect(await routes.planner.planPending()).toBe(1);
    await feed(onRoad, [{ minAgo: 1, alongM: 30_000 }]);
    const drop2 = await newDrop();
    await moveDrop(onRoad.tripId, drop2);
    expect(await routes.planner.planPending()).toBe(1);
    expect(await routed(onRoad.tripId)).toEqual([
      { version: 1, delivery_point_id: onRoad.drop },
      { version: 2, delivery_point_id: drop2 },
    ]);
    expect(await routes.planner.planPending()).toBe(0); // routed once
  });

  it('refreshes the ETA every minute but still raises DELAY only after 2 evaluations 15 min apart', async () => {
    const trip = await setup(60, 180);
    await routes.planner.planPending();
    await promise(trip.tripId, trip.promisedInMin);
    await feed(
      trip,
      Array.from({ length: 37 }, (_, i) => ({ minAgo: 180 - i * 5, alongM: i * 833 })),
    );
    const t0 = Date.now();
    await rules.tick(t0);
    const first = await redis.hget(`trk:trip:${trip.tripId}:eta`, 'evaluatedAt');
    expect(Number(first)).toBe(t0);

    await rules.tick(t0 + 2 * 60_000); // ETA refreshed, but no second alert evaluation yet
    expect(Number(await redis.hget(`trk:trip:${trip.tripId}:eta`, 'evaluatedAt'))).toBe(
      t0 + 2 * 60_000,
    );
    expect(
      await ds.query(`SELECT count(*)::int AS n FROM tracking.alerts WHERE rule_id = 'DELAY-GPS'`),
    ).toEqual([{ n: 0 }]);

    await rules.tick(t0 + 16 * 60_000);
    expect(
      await ds.query(`SELECT count(*)::int AS n FROM tracking.alerts WHERE rule_id = 'DELAY-GPS'`),
    ).toEqual([{ n: 1 }]);
  });

  it('SIM fixes move the in-transit progress and remaining km', async () => {
    const trip = await setup(600, 60);
    await routes.planner.planPending();
    await feed(
      trip,
      Array.from({ length: 7 }, (_, i) => ({ minAgo: 30 - i * 5, alongM: 20_000 + i * 2_000 })),
      'sim',
    );
    await rules.tick(Date.now());
    const view = await request(app)
      .get(`/v1/trips/${trip.tripId}`)
      .set('Authorization', `Bearer ${token()}`);
    expect(view.body.data.eta).toMatchObject({ stale: false, stage: null });
    expect(view.body.data.eta.remainingKm).toBeCloseTo(111.2 - 32, 0);
  });

  it('a route planned after the SIM fixes: progress rebuilt from them, stale ETA and km covered shown', async () => {
    const trip = await setup(600, 480);
    // SIM fixes every 20 min from 7 h to 3 h ago (0 → 40 km), before the trip had any route.
    await feed(
      trip,
      Array.from({ length: 13 }, (_, i) => ({ minAgo: 420 - i * 20, alongM: i * 3_333 })),
      'sim',
    );
    const before = await request(app)
      .get(`/v1/trips/${trip.tripId}`)
      .set('Authorization', `Bearer ${token()}`);
    expect(before.body.data).toMatchObject({ eta: null, coveredKm: null, route: null });
    // No route: km covered is the filtered SIM distance (straight lines, ~40 km).
    expect(before.body.data.distanceKmBySource.sim).toBeCloseTo(40, 0);

    await routes.planner.planPending();
    // The processor cached "no route" while the fixes came in; that cache lives 60 s.
    routes.store.invalidate(trip.tripId);
    await rules.tick(Date.now());
    const after = await request(app)
      .get(`/v1/trips/${trip.tripId}`)
      .set('Authorization', `Bearer ${token()}`);
    // The last fix is 3 h old: the ETA is the estimate from the last known progress, marked stale.
    expect(after.body.data.eta).toMatchObject({ stale: true });
    expect(after.body.data.eta.remainingKm).toBeCloseTo(111.2 - 40, 0);
    expect(after.body.data.coveredKm).toBeCloseTo(40, 0);

    // Live fixes carry on from the rebuilt progress; a fresh one clears the stale mark.
    await feed(trip, [{ minAgo: 1, alongM: 50_000 }], 'sim');
    await rules.tick(Date.now() + 2 * 60_000);
    const live = await request(app)
      .get(`/v1/trips/${trip.tripId}`)
      .set('Authorization', `Bearer ${token()}`);
    expect(live.body.data.eta).toMatchObject({ stale: false });
    expect(live.body.data.coveredKm).toBeCloseTo(50, 0);
  });

  it("no ETA of our own: a SIM trip shows Intugine's, until ours exists or the truck reaches the drop", async () => {
    const trip = await setup(600, 120);
    const view = async () =>
      (await request(app).get(`/v1/trips/${trip.tripId}`).set('Authorization', `Bearer ${token()}`))
        .body.data;
    const etaAtMs = Date.now() + 5 * 3_600_000;
    await new RedisSimEtas(redis).save(trip.tripId, {
      etaAtMs,
      asOfMs: Date.now() - 10 * 60_000,
      distanceRemainedM: 150_000,
      timeRemainedS: 5 * 3600,
    });

    // No route of ours: Intugine's ETA.
    expect((await view()).eta).toMatchObject({
      basis: 'sim_provider',
      etaAt: new Date(etaAtMs).toISOString(),
      remainingKm: 150,
      speedKmh: 30,
      stale: false,
    });
    const listed = await request(app).get('/v1/trips').set('Authorization', `Bearer ${token()}`);
    expect(
      listed.body.data.trips.find((t: { tripId: string }) => t.tripId === trip.tripId).eta,
    ).toMatchObject({ basis: 'sim_provider' });

    // Ours, once worked out, wins.
    await routes.planner.planPending();
    routes.store.invalidate(trip.tripId);
    await feed(trip, [{ minAgo: 2, alongM: 20_000 }], 'sim');
    await rules.tick(Date.now());
    expect((await view()).eta.basis).not.toBe('sim_provider');

    // At the drop, no ETA from Intugine (ours stops there too).
    await redis.del(`trk:trip:${trip.tripId}:eta`);
    await ds.query(
      `UPDATE loads.loads SET status = 'reached_unloading', reached_delivery_point_at = now() WHERE id = $1`,
      [trip.tripId],
    );
    expect((await view()).eta).toBeNull();
  });

  it('pre-transit: a truck_assigned trip gets a delivery ETA (approach + dwell + route), no alerts', async () => {
    const trip = await setup(-600, 60, 'truck_assigned'); // promise long past: must not alert
    await routes.planner.planPending();
    // The truck is ~22 km short of the plant (south of it, on no drawn approach leg).
    await redis.hset(`trk:veh:${trip.vehicleId}:latest`, {
      tenantId: TENANT,
      lat: '28.4',
      lng: '77.2',
      recordedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
      source: 'sim',
      motion: 'moving',
      tripId: trip.tripId,
    });
    const now = Date.now();
    await rules.tick(now);

    const list = await request(app)
      .get('/v1/trips?state=active')
      .set('Authorization', `Bearer ${token()}`);
    const [listed] = list.body.data.trips;
    expect(listed.eta).toMatchObject({
      basis: 'pre_transit',
      stage: 'truck_assigned',
      stale: false,
    });
    // ~22.2 km × 1.3 approach at 30 km/h (no approach leg drawn) + 240 min at the plant +
    // the 111.2 km route at the prior pace (= 350 km/day overall).
    const approachKm = 22.24 * 1.3;
    expect(listed.eta.remainingKm).toBeCloseTo(approachKm + 111.2, 0);
    const expectedEta = now + (approachKm / 30 + 111.2 / (350 / 24)) * 3_600_000 + 240 * 60_000;
    expect(Math.abs(Date.parse(listed.eta.etaAt) - expectedEta)).toBeLessThan(5 * 60_000);
    expect(
      await ds.query(`SELECT count(*)::int AS n FROM tracking.alerts WHERE rule_id = 'DELAY-GPS'`),
    ).toEqual([{ n: 0 }]);
  });

  it('a failing delay step does not stop the pre-transit ETA', async () => {
    const trip = await setup(600, 60, 'in_transit_loading');
    await routes.planner.planPending();
    await redis.hset(`trk:veh:${trip.vehicleId}:latest`, {
      tenantId: TENANT,
      lat: '28.55',
      lng: '77.2',
      recordedAt: new Date().toISOString(),
      source: 'driver_app',
      motion: 'moving',
      tripId: trip.tripId,
    });
    const broken = vi
      .spyOn(routes.repository, 'inTransitTripsWithRoute')
      .mockRejectedValue(new Error('boom'));
    try {
      await rules.tick(Date.now());
    } finally {
      broken.mockRestore();
    }
    expect(await redis.hgetall(`trk:trip:${trip.tripId}:eta`)).toMatchObject({
      basis: 'pre_transit',
      stage: 'in_transit_loading',
      stale: '0',
    });
  });

  it('pre-transit: no position yet → eta stays null', async () => {
    const trip = await setup(600, 60, 'truck_assigned');
    await routes.planner.planPending();
    await rules.tick(Date.now());
    const view = await request(app)
      .get(`/v1/trips/${trip.tripId}`)
      .set('Authorization', `Bearer ${token()}`);
    expect(view.body.data.eta).toBeNull();
  });

  it('"already late" alerts at once: Warning when under 240 min late', async () => {
    const trip = await setup(-30, 300); // promised 30 min ago
    await routes.planner.planPending();
    await promise(trip.tripId, trip.promisedInMin);
    await feed(trip, [{ minAgo: 1, alongM: 90_000 }]);
    await rules.tick(Date.now());
    const [alert] = await ds.query(
      `SELECT severity, title FROM tracking.alerts WHERE rule_id = 'DELAY-GPS'`,
    );
    expect(alert).toEqual({ severity: 'warning', title: 'Delivery is already late' });
  });

  it('a SIM-tracked trip that is already late raises DELAY-SIM (source sim), not DELAY-GPS', async () => {
    const trip = await setup(-30, 300);
    await routes.planner.planPending();
    await promise(trip.tripId, trip.promisedInMin);
    await feed(trip, [{ minAgo: 1, alongM: 90_000 }], 'sim');
    await rules.tick(Date.now());
    const alerts = await ds.query(`SELECT rule_id, severity, title FROM tracking.alerts`);
    expect(alerts).toEqual([
      { rule_id: 'DELAY-SIM', severity: 'warning', title: 'Delivery is already late' },
    ]);
    const [episode] = await ds.query(`SELECT rule_id, source FROM tracking.episodes`);
    expect(episode).toEqual({ rule_id: 'DELAY-SIM', source: 'sim' });
  });

  it('an open DELAY-SIM alert keeps its rule when the trip later reports on GPS: no second alert', async () => {
    const trip = await setup(-30, 300);
    await routes.planner.planPending();
    await promise(trip.tripId, trip.promisedInMin);
    await feed(trip, [{ minAgo: 10, alongM: 80_000 }], 'sim');
    await rules.tick(Date.now());
    await feed(trip, [{ minAgo: 1, alongM: 90_000 }]); // GPS is now the freshest
    await rules.tick(Date.now() + 16 * 60_000);
    const alerts = await ds.query(`SELECT rule_id, status FROM tracking.alerts`);
    expect(alerts).toEqual([{ rule_id: 'DELAY-SIM', status: 'open' }]);
  });

  it('"already late" alerts at once: Critical when 240+ min late', async () => {
    const trip = await setup(-300, 600); // promised 5 h ago
    await routes.planner.planPending();
    await promise(trip.tripId, trip.promisedInMin);
    await feed(trip, [{ minAgo: 1, alongM: 90_000 }]);
    await rules.tick(Date.now());
    const [alert] = await ds.query(
      `SELECT severity, title FROM tracking.alerts WHERE rule_id = 'DELAY-GPS'`,
    );
    expect(alert).toEqual({ severity: 'critical', title: 'Delivery is already late' });
  });

  it('DEV-GPS: 6 km driven 1.5 km off the corridor raises; ops approving the detour closes it', async () => {
    const trip = await setup(600, 60);
    await routes.planner.planPending();
    await feed(trip, [
      ...Array.from({ length: 10 }, (_, i) => ({ minAgo: 20 - i, alongM: 10_000 + i * 800 })),
      ...Array.from({ length: 10 }, (_, i) => ({
        minAgo: 9.5 - i, // recent: older (buffered) fixes never alert
        alongM: 18_000 + i * 700,
        offM: 1500,
      })),
    ]);
    const [dev] = await ds.query(
      `SELECT id, status FROM tracking.alerts WHERE rule_id = 'DEV-GPS'`,
    );
    expect(dev.status).toBe('open');

    const detour = ROAD.map((p) => ({ lat: p.lat, lng: Number((p.lng + 1500 * E).toFixed(5)) }));
    const forbidden = await request(app)
      .post(`/v1/trips/${trip.tripId}/route/approve`)
      .set('Authorization', `Bearer ${token()}`)
      .send({ reason: 'Bridge closed', polyline: encodePolyline(detour) });
    expect(forbidden.status).toBe(403);
    const approved = await request(app)
      .post(`/v1/trips/${trip.tripId}/route/approve`)
      .set('Authorization', `Bearer ${token({ permissions: ['tracking.routes.approve'] })}`)
      .send({ reason: 'Bridge closed', polyline: encodePolyline(detour) });
    expect(approved.status).toBe(201);
    expect(approved.body.data).toMatchObject({
      version: 2,
      kind: 'approved_alternate',
      closedDeviationAlerts: 1,
    });
    const [after] = await ds.query(
      `SELECT status, close_reason FROM tracking.alerts WHERE id = $1`,
      [dev.id],
    );
    expect(after).toEqual({ status: 'closed', close_reason: 'alternate_approved' });
  });

  it('without a provider, trips are marked no_api_key and retried later', async () => {
    const offline = createRoutesModule({
      dataSource: ds,
      redis,
      logger: silentLogger,
      provider: null,
      geocoder: null,
    });
    const trip = await setup(600, 60);
    await offline.planner.planPending();
    const [row] = await ds.query(
      `SELECT status AS route_status, attempts AS route_attempts FROM tracking.trip_route_status WHERE trip_id = $1`,
      [trip.tripId],
    );
    expect(row).toEqual({ route_status: 'no_api_key', route_attempts: 1 });
    expect(await offline.planner.planPending()).toBe(0); // backing off
  });

  it('plans a road route for a trip created from the tracking screen (typed addresses geocoded)', async () => {
    // Created trips now take master places only; one saved before that, with typed addresses.
    const [{ id: tripId }] = await ds.query(
      `INSERT INTO tracking.trips
         (tenant_id, code, status, origin_kind, origin_name, origin_address,
          destination_kind, destination_name, destination_address, vehicle_number, driver_phone,
          created_by)
       VALUES ($1, 'TRP-0001', 'waiting_first_ping', 'address', 'Depot', 'Ring Road, Delhi',
               'address', 'Warehouse', 'NH 58, Roorkee', 'UK07AB0002', '9876543210', $2)
       RETURNING id`,
      [TENANT, randomUUID()],
    );

    expect(await routes.planner.planPending()).toBe(1);
    // Neither typed address has coordinates, so both were geocoded (and not cached on a place).
    expect(geocoded).toEqual(['Depot, Ring Road, Delhi', 'Warehouse, NH 58, Roorkee']);

    const route = await request(app)
      .get(`/v1/trips/${tripId}/route`)
      .set('Authorization', `Bearer ${token()}`);
    expect(route.status).toBe(200);
    expect(route.body.data).toMatchObject({
      routeStatus: 'ok',
      encoding: 'google-polyline-5',
      polyline: encodePolyline(ROAD),
    });
    // Planned once: a second run has nothing left to do.
    expect(await routes.planner.planPending()).toBe(0);
  });
});
