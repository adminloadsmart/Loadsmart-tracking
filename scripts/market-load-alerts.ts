/**
 * Creates ONE market load assigned to Loadsmart and drives it in real time through the running
 * service until its alerts are raised, by the real pipeline: /driver socket -> stream ->
 * processor -> rule engine, plus the scheduler's time-driven rules (delay, e-way bill,
 * inactivity). Nothing here writes an alert itself; the script only plays the driver's phone.
 *
 *   npx tsx scripts/market-load-alerts.ts [--interval 5] [--tenant <uuid>] [--skip-silence]
 *   npx tsx scripts/market-load-alerts.ts --cleanup [--tenant <uuid>]
 *
 * Needs the service running against the same .env (ROLE=all, or realtime + processor +
 * scheduler) with ROUTE_PLANNER_ENABLED=true for the route-based alerts (DEV-GPS, DELAY-GPS).
 *
 * The load, in main's tables: posting_type 'market_fleet', route 'loadsmart' (Loadsmart carries
 * it), a market truck (plate only, no vehicle row), a market driver tracked by the driver app,
 * status in_transit_unloading. Manesar (IMT) plant -> Jaipur (Sitapura), NH48.
 *
 * Alerts it sets up, in story order:
 *   EWAY-EXPIRY  the load's e-way bill expired an hour ago, truck still on the road (critical)
 *   DELAY-GPS    promised delivery (the requisition's expected date) was yesterday: already late
 *   OVER-GPS     95 km/h for a minute (goods limit 80)
 *   HALT-GPS     stopped on the highway for 3 min
 *   DEV-GPS      leaves the planned route by ~900 m for 2 min, then rejoins
 *   INACT-GPS    the phone goes silent (30 min: the monitor's floor; --skip-silence to not wait)
 * The rule sheet's thresholds are 30-60 min, so the tenant gets short overrides in
 * tracking.rule_settings (halt 2 min, inactivity 30 min, 300 m corridor, delay checked every
 * minute). On the default demo tenant they stay; with --tenant the tenant's previous settings are
 * put back at the end of the run (and by --cleanup if the run was killed).
 *
 * The rows are kept after the run so the load and its alerts can be seen in the app / API;
 * --cleanup (or the next run) removes them.
 */
import 'dotenv/config';
import { randomUUID } from 'crypto';
import Redis from 'ioredis';
import jwt from 'jsonwebtoken';
import { Client } from 'pg';
import { io, type Socket } from 'socket.io-client';
import { decodePolyline } from '../src/modules/routes/route-geometry';
import { marketVehicleId } from '../src/modules/trips/trip-state';

// ---------------------------------------------------------------- settings
function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const has = (name: string) => process.argv.includes(`--${name}`);

const DEMO_TENANT = '7a1d0c55-3b2e-4f6a-9d8c-1e2f3a4b5c6d';
const TENANT = arg('tenant') ?? process.env.DEMO_TENANT ?? DEMO_TENANT;
const OWN_TENANT = TENANT === DEMO_TENANT;
const INTERVAL_S = Number(arg('interval') ?? 5);
const SOCKET_URL =
  process.env.SIM_URL ?? `http://localhost:${process.env.REALTIME_PORT ?? 4101}/driver`;
const SECRET = process.env.JWT_SECRET;
if (!SECRET) throw new Error('JWT_SECRET must be set (same as the service)');
if (!process.env.DATABASE_URL || !process.env.REDIS_URL) {
  throw new Error('DATABASE_URL and REDIS_URL must be set (same as the service)');
}

// Fixed ids: a rerun replaces the previous run's rows instead of piling them up.
const CUSTOMER_ID = 'b3c1f6a0-1d2e-4c3b-8a9f-000000000a01';
const LOADING_POINT_ID = 'b3c1f6a0-1d2e-4c3b-8a9f-000000000a02';
const DELIVERY_POINT_ID = 'b3c1f6a0-1d2e-4c3b-8a9f-000000000a03';
const REQUISITION_ID = 'b3c1f6a0-1d2e-4c3b-8a9f-000000000a04';
const DRIVER_ID = 'b3c1f6a0-1d2e-4c3b-8a9f-000000000a05';
const LOAD_ID = 'b3c1f6a0-1d2e-4c3b-8a9f-000000000a06';
const LOAD_CODE = 'LS-MKT-DEMO-001';
const PLATE = 'HR55AB1234';
const DRIVER_NAME = 'Market demo driver';
const DRIVER_PHONE = '9000012345';
const VEHICLE_ID = marketVehicleId(TENANT, PLATE);
const SYSTEM_USER = '00000000-0000-4000-8000-000000000000';
const BACKUP_KEY = `demo:market-load:rule-settings-backup:${TENANT}`;

const PLANT = { name: 'Manesar IMT plant', lat: 28.357, lng: 76.937 };
const DROP = { name: 'Jaipur Sitapura DC', lat: 26.779, lng: 75.841 };

/** Short thresholds so every alert shows up within minutes (see the header). */
const RULE_OVERRIDES: Record<string, Record<string, number>> = {
  'HALT-GPS': { recordAfterS: 60, alertAfterS: 120, endSpeedHoldS: 30 },
  'DEV-GPS': {
    corridorM: 300,
    ignoreNearEndsM: 1000,
    startAfterS: 60,
    startAfterOutsideM: 600,
    rejoinHoldS: 30,
  },
  'DELAY-GPS': { evaluateEveryMin: 1 },
  // The inactivity monitor only scans vehicles silent for 30+ min (MIN_THRESHOLD_MIN), so a
  // lower override would never be reached: 30 is the fastest INACT-GPS can fire.
  'INACT-GPS': { inactiveAfterMin: 30 },
};
/** --skip-silence: stop after the drive instead of waiting ~31 min for INACT-GPS (it still
 *  fires later on its own: the load stays in transit and the phone stays silent). */
const SKIP_SILENCE = has('skip-silence');
const EXPECTED = [
  'EWAY-EXPIRY',
  'DELAY-GPS',
  'OVER-GPS',
  'HALT-GPS',
  'DEV-GPS',
  ...(SKIP_SILENCE ? [] : ['INACT-GPS']),
];

// ---------------------------------------------------------------- output
const color = (code: number) => (s: string) => `\x1b[${code}m${s}\x1b[0m`;
const [bold, dim, green, red, yellow, cyan] = [1, 2, 32, 31, 33, 36].map(color);
const started = Date.now();
const clock = () => {
  const s = Math.floor((Date.now() - started) / 1000);
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
};
const log = (tag: string, text: string, paint = (s: string) => s) =>
  console.log(`${dim(clock())} ${paint(tag.padEnd(7))} ${text}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- geometry
interface LatLng {
  lat: number;
  lng: number;
}
const R = 6_371_000;
const rad = (d: number) => (d * Math.PI) / 180;
function distM(a: LatLng, b: LatLng): number {
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/** A polyline you can walk by distance, with an optional sideways offset (metres, + = left). */
class Path {
  private readonly cum: number[] = [0];
  constructor(private readonly pts: LatLng[]) {
    for (let i = 1; i < pts.length; i += 1)
      this.cum.push(this.cum[i - 1] + distM(pts[i - 1], pts[i]));
  }
  get length(): number {
    return this.cum[this.cum.length - 1];
  }
  private at(d: number): LatLng {
    const x = Math.max(0, Math.min(d, this.length));
    let i = 1;
    while (i < this.cum.length - 1 && this.cum[i] < x) i += 1;
    const seg = this.cum[i] - this.cum[i - 1] || 1;
    const f = (x - this.cum[i - 1]) / seg;
    const [a, b] = [this.pts[i - 1], this.pts[i]];
    return { lat: a.lat + (b.lat - a.lat) * f, lng: a.lng + (b.lng - a.lng) * f };
  }
  point(d: number, offsetM = 0): LatLng {
    const p = this.at(d);
    if (offsetM === 0) return p;
    const q = this.at(d + 50);
    // Unit vector along the road in metres (east, north), turned 90° left.
    const east = (q.lng - p.lng) * Math.cos(rad(p.lat)) * (Math.PI / 180) * R;
    const north = (q.lat - p.lat) * (Math.PI / 180) * R;
    const n = Math.hypot(east, north) || 1;
    const [le, ln] = [-north / n, east / n];
    return {
      lat: p.lat + ((ln * offsetM) / R) * (180 / Math.PI),
      lng: p.lng + ((le * offsetM) / (R * Math.cos(rad(p.lat)))) * (180 / Math.PI),
    };
  }
}

// ---------------------------------------------------------------- database
async function backupAndOverrideRules(pg: Client, redis: Redis) {
  if (!OWN_TENANT && !(await redis.exists(BACKUP_KEY))) {
    const { rows } = await pg.query(
      `SELECT rule_id, enabled, params FROM tracking.rule_settings WHERE tenant_id = $1`,
      [TENANT],
    );
    await redis.set(BACKUP_KEY, JSON.stringify(rows));
  }
  for (const [ruleId, params] of Object.entries(RULE_OVERRIDES)) {
    await pg.query(
      `INSERT INTO tracking.rule_settings (tenant_id, rule_id, enabled, params, updated_by)
       VALUES ($1, $2, true, $3, $4)
       ON CONFLICT (tenant_id, rule_id) DO UPDATE
         SET enabled = true, params = tracking.rule_settings.params || EXCLUDED.params,
             updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [TENANT, ruleId, JSON.stringify(params), SYSTEM_USER],
    );
  }
}

/** Puts back a real tenant's own rule settings (no-op on the demo tenant). */
async function restoreRules(pg: Client, redis: Redis) {
  if (OWN_TENANT) return;
  const saved = await redis.get(BACKUP_KEY);
  if (!saved) return;
  const rows: Array<{ rule_id: string; enabled: boolean | null; params: unknown }> =
    JSON.parse(saved);
  await pg.query(`DELETE FROM tracking.rule_settings WHERE tenant_id = $1 AND rule_id = ANY($2)`, [
    TENANT,
    Object.keys(RULE_OVERRIDES),
  ]);
  for (const row of rows.filter((r) => r.rule_id in RULE_OVERRIDES)) {
    await pg.query(
      `INSERT INTO tracking.rule_settings (tenant_id, rule_id, enabled, params, updated_by)
       VALUES ($1, $2, $3, $4, $5)`,
      [TENANT, row.rule_id, row.enabled, JSON.stringify(row.params), SYSTEM_USER],
    );
  }
  await redis.del(BACKUP_KEY);
  log('RULES', `restored tenant ${TENANT}'s own rule settings`, dim);
}

async function cleanup(pg: Client, redis: Redis) {
  const exists = await pg.query(`SELECT 1 FROM loads.loads WHERE id = $1`, [LOAD_ID]);
  if (exists.rowCount) {
    // End the load first so the TripWatcher drops the driver from the active-trip index.
    await pg.query(
      `UPDATE loads.loads SET status = 'cancelled', cancelled_at = now(), updated_at = clock_timestamp()
       WHERE id = $1`,
      [LOAD_ID],
    );
    for (let i = 0; i < 40 && (await redis.get(`trk:drv:${DRIVER_ID}:active_trip`)); i += 1) {
      await sleep(500);
    }
  }
  const byTrip = [
    'tracking.alerts',
    'tracking.episodes',
    'tracking.trip_notices',
    'tracking.trip_start_events',
    'tracking.trip_driver_changes',
    'tracking.location_points',
    'tracking.location_points_short',
  ];
  for (const table of byTrip) {
    await pg
      .query(`DELETE FROM ${table} WHERE trip_id = $1 OR (tenant_id = $2 AND vehicle_id = $3)`, [
        LOAD_ID,
        TENANT,
        VEHICLE_ID,
      ])
      .catch(() => pg.query(`DELETE FROM ${table} WHERE trip_id = $1`, [LOAD_ID]));
  }
  for (const table of [
    'tracking.trip_routes',
    'tracking.trip_route_status',
    'tracking.trip_approach_routes',
  ]) {
    await pg.query(`DELETE FROM ${table} WHERE trip_id = $1`, [LOAD_ID]);
  }
  for (const table of ['tracking.geofence_events', 'tracking.geofence_dwell_events']) {
    await pg.query(`DELETE FROM ${table} WHERE load_id = $1`, [LOAD_ID]);
  }
  await pg.query(`DELETE FROM loads.loads WHERE id = $1`, [LOAD_ID]);
  await pg.query(`DELETE FROM loads.requisitions WHERE id = $1`, [REQUISITION_ID]);
  await pg.query(`DELETE FROM masters.drivers WHERE id = $1`, [DRIVER_ID]);
  await pg.query(`DELETE FROM customers.customer_delivery_points WHERE id = $1`, [
    DELIVERY_POINT_ID,
  ]);
  await pg.query(`DELETE FROM masters.loading_points WHERE id = $1`, [LOADING_POINT_ID]);
  await pg.query(`DELETE FROM customers.customers WHERE id = $1`, [CUSTOMER_ID]);
  if (OWN_TENANT) {
    await pg.query(`DELETE FROM tracking.rule_settings WHERE tenant_id = $1`, [TENANT]);
  } else {
    await restoreRules(pg, redis);
  }
  await redis.del(`trk:trip:${LOAD_ID}:eta`, `trk:delay:${LOAD_ID}`);
}

async function seed(pg: Client) {
  await pg.query('BEGIN');
  try {
    await pg.query(
      `INSERT INTO customers.customers (id, tenant_id, name, mobile, created_by)
       VALUES ($1, $2, 'Market demo customer', '9000000001', $3)`,
      [CUSTOMER_ID, TENANT, SYSTEM_USER],
    );
    await pg.query(
      `INSERT INTO masters.loading_points (id, tenant_id, title, address_line_1, city, state, pin_code, latitude, longitude)
       VALUES ($1, $2, $3, 'Sector 8, IMT Manesar', 'Gurugram', 'HR', '122051', $4, $5)`,
      [LOADING_POINT_ID, TENANT, PLANT.name, PLANT.lat, PLANT.lng],
    );
    await pg.query(
      `INSERT INTO customers.customer_delivery_points (id, tenant_id, customer_id, location, city, state, pin_code, latitude, longitude)
       VALUES ($1, $2, $3, $4, 'Jaipur', 'RJ', '302022', $5, $6)`,
      [DELIVERY_POINT_ID, TENANT, CUSTOMER_ID, DROP.name, DROP.lat, DROP.lng],
    );
    // Expected delivery yesterday: the load is already late (DELAY-GPS).
    await pg.query(
      `INSERT INTO loads.requisitions (id, tenant_id, code, customer_id, quantity_tonnes, loading_point_id,
         customer_delivery_point_id, expected_delivery_date, pickup_date, customer_po_number)
       VALUES ($1, $2, 'LS-MKT-DEMO-REQ', $3, 24, $4, $5, current_date - 1, current_date - 2, 'MKT-DEMO')`,
      [REQUISITION_ID, TENANT, CUSTOMER_ID, LOADING_POINT_ID, DELIVERY_POINT_ID],
    );
    // A market driver works for the transporter, not the shipper: no tenant relation.
    await pg.query(
      `INSERT INTO masters.drivers (id, full_name, phone_number) VALUES ($1, $2, $3)`,
      [DRIVER_ID, DRIVER_NAME, DRIVER_PHONE],
    );
    await pg.query(
      `INSERT INTO loads.loads (id, tenant_id, code, title, status, posting_type, route, requisition_id,
         vehicle_number, driver_id, driver_number, driver_name, planned_capacity_tonnes,
         tracking_source, loading_point_id, eway_bill_number, eway_bill_expires_at, elr_number,
         truck_assigned_at, memo_accepted_at, in_transit_loading_at, at_plant_at,
         loading_confirmed_at, in_transit_at)
       VALUES ($1, $2, $3, 'Market load - Manesar to Jaipur', 'in_transit_unloading', 'market_fleet',
         'loadsmart', $4, $5, $6, $7, $8, 24, 'driver_app', $9, 'EWB-DEMO-0001',
         now() - interval '1 hour', 'LR-DEMO-0001',
         now() - interval '6 hours', now() - interval '6 hours', now() - interval '5 hours',
         now() - interval '3 hours', now() - interval '2 minutes', now() - interval '1 minute')`,
      [
        LOAD_ID,
        TENANT,
        LOAD_CODE,
        REQUISITION_ID,
        PLATE,
        DRIVER_ID,
        DRIVER_PHONE,
        DRIVER_NAME,
        LOADING_POINT_ID,
      ],
    );
    await pg.query('COMMIT');
  } catch (err) {
    await pg.query('ROLLBACK');
    throw err;
  }
}

async function plannedRoute(pg: Client): Promise<LatLng[] | null> {
  const { rows } = await pg.query(
    `SELECT polyline FROM tracking.trip_routes WHERE trip_id = $1 AND kind = 'planned'
     ORDER BY version DESC LIMIT 1`,
    [LOAD_ID],
  );
  return rows[0]?.polyline ? decodePolyline(rows[0].polyline) : null;
}

interface AlertRow {
  rule_id: string;
  severity: string;
  status: string;
  title: string;
  opened_at: Date;
}
const alerts = async (pg: Client): Promise<AlertRow[]> =>
  (
    await pg.query(
      `SELECT rule_id, severity, status, title, opened_at FROM tracking.alerts
       WHERE trip_id = $1 OR (tenant_id = $2 AND vehicle_id = $3) ORDER BY opened_at`,
      [LOAD_ID, TENANT, VEHICLE_ID],
    )
  ).rows;

// ---------------------------------------------------------------- the phone
function connect(): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = io(SOCKET_URL, {
      transports: ['websocket'],
      reconnection: true,
      // Identity token (no tenantId): a market driver is let in because a load names them.
      auth: (cb) =>
        cb({
          token: jwt.sign({ id: DRIVER_ID, purpose: 'driver-access', jti: randomUUID() }, SECRET!, {
            algorithm: 'HS256',
            expiresIn: 3600,
          }),
        }),
    });
    socket.once('connect', () => resolve(socket));
    socket.once('connect_error', (err) => {
      socket.disconnect();
      reject(new Error(`driver socket ${SOCKET_URL}: ${err.message} — is the service running?`));
    });
  });
}

// ---------------------------------------------------------------- the run
async function main() {
  const pg = new Client({ connectionString: process.env.DATABASE_URL });
  const redis = new Redis(process.env.REDIS_URL!);
  await pg.connect();
  let socket: Socket | null = null;
  const close = async () => {
    socket?.disconnect();
    await Promise.allSettled([pg.end(), redis.quit()]);
  };

  if (has('cleanup')) {
    await cleanup(pg, redis);
    console.log(green(`Removed market demo load ${LOAD_CODE} and its tracking rows.`));
    return close();
  }

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      console.log(`\n${signal}: stopping (rows kept; --cleanup removes them)`);
      void restoreRules(pg, redis)
        .catch(() => undefined)
        .then(close)
        .then(() => process.exit(130));
    });
  }

  console.log(bold(`\nMarket load assigned to Loadsmart: ${PLANT.name} -> ${DROP.name}`));
  console.log(dim(`tenant ${TENANT}${OWN_TENANT ? ' (demo)' : ''}, fix every ${INTERVAL_S}s\n`));

  await cleanup(pg, redis); // a previous run's rows
  await backupAndOverrideRules(pg, redis);
  log('RULES', `short thresholds for ${Object.keys(RULE_OVERRIDES).join(', ')}`, dim);
  await seed(pg);
  log(
    'LOAD',
    `${LOAD_CODE} (${LOAD_ID}) market_fleet / route=loadsmart, truck ${PLATE}, in transit`,
    bold,
  );
  log('LOAD', `e-way bill expired 1 h ago; promised delivery was yesterday`, yellow);

  // The TripWatcher indexes the load; until then the socket would refuse the market driver.
  const deadline = Date.now() + 60_000;
  while (!(await redis.get(`trk:drv:${DRIVER_ID}:active_trip`))) {
    if (Date.now() > deadline) {
      throw new Error('the load was not indexed within 60 s — is the scheduler role running?');
    }
    await sleep(500);
  }
  log('TRIP', `active-trip index has the driver (vehicle ${VEHICLE_ID})`, green);
  socket = await connect();
  log('PHONE', `driver app connected to ${SOCKET_URL}`, green);

  // Drive: straight line until the planner's route shows up, then along the route.
  let path = new Path([PLANT, DROP]);
  let onRoute = false;
  let d = 0;
  let offset = 0;
  let last: LatLng | null = null;
  let accepted = 0;
  const rejected: Record<string, number> = {};

  const fix = async (kmh: number, targetOffset = offset) => {
    d += (kmh / 3.6) * INTERVAL_S;
    offset = targetOffset;
    let p = path.point(d, offset);
    let speed = kmh;
    if (kmh === 0) {
      // Parked: a few metres of GPS wander, no speed.
      p = { lat: p.lat + (Math.random() - 0.5) * 4e-5, lng: p.lng + (Math.random() - 0.5) * 4e-5 };
    } else if (last) {
      speed = (distM(last, p) / INTERVAL_S) * 3.6; // what the phone would measure
    }
    last = p;
    const ack = await socket!.timeout(10_000).emitWithAck('loc', {
      pointId: randomUUID(),
      lat: p.lat,
      lng: p.lng,
      accuracy: 8,
      speed: speed / 3.6, // m/s, as Android reports it
      bearing: 0,
      recordedAt: new Date().toISOString(),
      isMock: false,
      batteryPct: 76,
      provider: 'fused',
      appState: 'background',
    });
    if (ack.ok) accepted += ack.accepted;
    else rejected[ack.error] = (rejected[ack.error] ?? 0) + 1;
    await sleep(INTERVAL_S * 1000);
  };
  const forSeconds = async (seconds: number, step: (i: number, n: number) => Promise<void>) => {
    const n = Math.max(1, Math.round(seconds / INTERVAL_S));
    for (let i = 0; i < n; i += 1) await step(i, n);
  };

  log('DRIVE', 'leaving the plant, waiting for the planned route …', cyan);
  for (let waited = 0; waited < 120 && !onRoute; waited += INTERVAL_S) {
    await fix(12);
    const route = await plannedRoute(pg);
    if (route && route.length > 1) {
      path = new Path(route);
      onRoute = true;
      log('ROUTE', `planned route ${(path.length / 1000).toFixed(0)} km, driving along it`, green);
    }
  }
  if (!onRoute) {
    log('ROUTE', 'no planned route yet (planner off?) — DEV-GPS / DELAY-GPS may not fire', yellow);
  }

  log('DRIVE', 'cruising at 55 km/h', cyan);
  await forSeconds(90, () => fix(55));

  log('OVER', 'speeding at 95 km/h for 60 s (limit 80) -> OVER-GPS', yellow);
  await forSeconds(60, () => fix(95));
  await forSeconds(30, () => fix(55));

  log('HALT', 'stopped on the highway for 3 min -> HALT-GPS', yellow);
  await forSeconds(180, () => fix(0));
  log('DRIVE', 'moving again', cyan);
  await forSeconds(60, () => fix(55));

  log('DEV', 'leaving the route by ~900 m for 2 min -> DEV-GPS', yellow);
  await forSeconds(60, (i, n) => fix(40, (900 * (i + 1)) / n));
  await forSeconds(120, () => fix(40, 900));
  await forSeconds(60, (i, n) => fix(40, 900 - (900 * (i + 1)) / n));
  log('DRIVE', 'back on the route', cyan);
  await forSeconds(60, () => fix(55, 0));

  // Up to the threshold plus two scheduler ticks of slack; ends as soon as INACT-GPS is raised.
  const silenceS = SKIP_SILENCE ? 30 : RULE_OVERRIDES['INACT-GPS'].inactiveAfterMin * 60 + 180;
  log(
    'SILENT',
    SKIP_SILENCE
      ? 'phone goes quiet (--skip-silence: INACT-GPS will follow ~30 min from now)'
      : `phone goes quiet, up to ${silenceS / 60} min -> INACT-GPS`,
    yellow,
  );
  socket.disconnect();
  socket = null;
  const seen = new Set<string>();
  for (let s = 0; s <= silenceS && !seen.has('INACT-GPS'); s += 10) {
    for (const a of await alerts(pg)) {
      if (seen.has(a.rule_id)) continue;
      seen.add(a.rule_id);
      log('ALERT', `${a.rule_id} ${a.severity}: ${a.title}`, red);
    }
    if (s > 0 && s % 300 === 0) log('SILENT', `${s / 60} min without a fix …`, dim);
    await sleep(10_000);
  }

  // ---------------------------------------------------------------- checklist
  const raised = await alerts(pg);
  const rules = new Set(raised.map((a) => a.rule_id));
  console.log(
    bold(`\nFixes accepted: ${accepted}`) + dim(`  rejected: ${JSON.stringify(rejected)}`),
  );
  console.log(bold('Alerts for this load:'));
  for (const a of raised) {
    console.log(
      `  ${a.rule_id.padEnd(12)} ${a.severity.padEnd(9)} ${a.status.padEnd(8)} ${a.title}`,
    );
  }
  let missing = 0;
  console.log(bold('\nChecklist:'));
  for (const rule of EXPECTED) {
    const ok = rules.has(rule);
    if (!ok) missing += 1;
    console.log(`  ${ok ? green('✔') : red('✘')} ${rule}`);
  }
  console.log(
    dim(
      `\nLoad ${LOAD_CODE} (${LOAD_ID}) is kept in transit for the app / API.` +
        `\nRemove it with: npx tsx scripts/market-load-alerts.ts --cleanup${OWN_TENANT ? '' : ` --tenant ${TENANT}`}`,
    ),
  );
  await restoreRules(pg, redis);
  await close();
  process.exitCode = missing ? 1 : 0;
}

main().catch((err) => {
  console.error(red(String(err?.stack ?? err)));
  process.exit(1);
});
