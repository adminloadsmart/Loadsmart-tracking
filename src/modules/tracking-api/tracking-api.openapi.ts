import { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { API_VERSION_PREFIX } from '../../shared/constants/api';
import { authenticated, authErrors, errorContent, TAGS } from '../../shared/openapi/core';
import {
  createTripSchema,
  endTripSchema,
  listTripsSchema,
  timelineSchema,
  tripParamsSchema,
  tripTrackSchema,
  updateTripSchema,
  vehicleParamsSchema,
} from './tracking-api.validators';

const BASE = API_VERSION_PREFIX;

export function registerTrackingApiOpenApi(registry: OpenAPIRegistry): void {
  registry.registerPath({
    method: 'get',
    path: `${BASE}/vehicles/live`,
    tags: [TAGS.VEHICLES],
    operationId: 'vehicles.live',
    ...authenticated(
      'Every vehicle in scope with its latest position, for the fleet map (up to 5,000).',
    ),
    responses: {
      200: {
        description:
          '{ vehicles: [{ vehicleId, registrationNumber, kind, gpsProvider, gpsEnabled, activeTripId, position | null }], truncated }',
      },
      ...authErrors,
    },
  });

  registry.registerPath({
    method: 'get',
    path: `${BASE}/vehicles/{vehicleId}/location`,
    tags: [TAGS.VEHICLES],
    operationId: 'vehicles.location',
    ...authenticated('One vehicle’s live item — the same shape as an entry of /vehicles/live.'),
    request: { params: vehicleParamsSchema.shape.params },
    responses: {
      200: { description: 'Vehicle item with position | null' },
      400: { description: 'Validation failed', ...errorContent },
      ...authErrors,
      404: { description: 'Vehicle not found or outside scope', ...errorContent },
    },
  });

  registry.registerPath({
    method: 'get',
    path: `${BASE}/vehicles/{vehicleId}/stats`,
    tags: [TAGS.VEHICLES],
    operationId: 'vehicles.stats',
    ...authenticated(
      "The vehicle's day stats from its own GPS device (India days): today's distance, running / stopped / idle minutes and max / average speed, km per day for the last 7 days, and the newest fix's device readings.",
    ),
    request: { params: vehicleParamsSchema.shape.params },
    responses: {
      200: {
        description:
          '{ vehicleId, timezone, today { from, to, distanceKm, runningMin, stoppedMin, idleMin | null, maxSpeedKmh | null, avgSpeedKmh | null }, days [{ date, distanceKm }], device { lastFixAt, batteryPct, ignition, deviceStatus } | null }',
      },
      ...authErrors,
      404: { description: 'Vehicle not found or outside scope', ...errorContent },
    },
  });

  registry.registerPath({
    method: 'get',
    path: `${BASE}/vehicles/{vehicleId}/timeline`,
    tags: [TAGS.VEHICLES],
    operationId: 'vehicles.timeline',
    ...authenticated(
      'Where the vehicle went over a window (max 7 days), on a trip or not. Windows up to 24 h within the last 6 days use raw points; longer or older ones use one-minute summaries.',
    ),
    request: {
      params: timelineSchema.shape.params,
      query: timelineSchema.shape.query,
    },
    responses: {
      200: {
        description:
          'Encoded polyline { encoding, polyline, pointCount, firstAt, lastAt, resolution } plus granularity: raw | 1min',
      },
      400: {
        description: 'Validation failed, `to` <= `from`, or window > 7 days',
        ...errorContent,
      },
      ...authErrors,
      404: { description: 'Vehicle not found or outside scope', ...errorContent },
    },
  });

  registry.registerPath({
    method: 'get',
    path: `${BASE}/trips`,
    tags: [TAGS.TRIPS],
    operationId: 'trips.list',
    ...authenticated(
      'Trips in scope by tracking state, newest first. `q` filters by load code, customer, truck, driver, or origin/destination.',
    ),
    request: { query: listTripsSchema.shape.query },
    responses: {
      200: {
        description:
          "{ trips: [trip summary + position | null + eta | null] }. eta = delivery ETA { etaAt, promisedAt, projectedDelayMin, remainingKm, speedKmh, paceFactor, basis (planned | blended | observed | pre_transit | sim_provider), stage, stale, evaluatedAt }, from truck assignment on (refreshed every minute): Google expected time for the route ahead × the truck pace factor; null until the trip has a planned route and, before the plant, a position. When that can't be worked out, a SIM trip still on its way gets Intugine's own ETA (basis sim_provider: location time + OSM car time, no halts; remainingKm / speedKmh may be null; stale after 60 min).",
      },
      400: { description: 'Validation failed', ...errorContent },
      ...authErrors,
    },
  });

  registry.registerPath({
    method: 'post',
    path: `${BASE}/trips`,
    tags: [TAGS.TRIPS],
    operationId: 'trips.create',
    ...authenticated(
      "Creates a trip tracked without a load (the tracking screen's Create trip drawer), stored in " +
        "tracking.trips with the tenant's next TRP-#### code. It starts active and is returned by " +
        'GET /trips and /trips/{tripId} like a load trip, with `trackingOnly: true`, `direction`, ' +
        '`transporterName`/`transporterPhone`, `loadingReportingAt` and `appointment`. A picked ' +
        'loading point / customer address (`id`) gives the map its coordinates; a typed address ' +
        '(`kind: address`) is refused: both ends are master places. Tracking starts with its first ping. Organization ' +
        'accounts only.',
    ),
    request: { body: { content: { 'application/json': { schema: createTripSchema.shape.body } } } },
    responses: {
      201: { description: 'The created trip, in the GET /trips/{tripId} shape' },
      400: {
        description: 'Validation failed, or a platform-admin (all-tenant) caller',
        ...errorContent,
      },
      409: {
        description:
          'The truck, or the driver number, is already on an active trip (or a load on the road) in this account',
        ...errorContent,
      },
      ...authErrors,
    },
  });

  registry.registerPath({
    method: 'patch',
    path: `${BASE}/trips/{tripId}`,
    tags: [TAGS.TRIPS],
    operationId: 'trips.update',
    ...authenticated(
      'Edit tracking on an active trip created from the tracking screen: its truck, driver, ' +
        'destination or LR number. A new truck or driver number is tracked as on create (vehicle, ' +
        'driver account and tracking source decided again). Load trips are edited from the load.',
    ),
    request: {
      params: updateTripSchema.shape.params,
      body: { content: { 'application/json': { schema: updateTripSchema.shape.body } } },
    },
    responses: {
      200: { description: 'The edited trip, in the GET /trips/{tripId} shape' },
      400: {
        description: 'Validation failed, the trip has ended, or it is a load trip',
        ...errorContent,
      },
      404: { description: 'No such trip in scope', ...errorContent },
      409: {
        description:
          'The new truck, or driver number, is already on another active trip in this account',
        ...errorContent,
      },
      ...authErrors,
    },
  });

  registry.registerPath({
    method: 'post',
    path: `${BASE}/trips/{tripId}/end`,
    tags: [TAGS.TRIPS],
    operationId: 'trips.end',
    ...authenticated(
      'Ends (`status: ended`, the default) or cancels a trip created with POST /trips; it then ' +
        'lists under state=ended. Load trips end with their load and are refused here.',
    ),
    request: {
      params: endTripSchema.shape.params,
      body: { content: { 'application/json': { schema: endTripSchema.shape.body } } },
    },
    responses: {
      200: { description: 'The trip, now ended or cancelled' },
      400: { description: 'Validation failed, already ended, or a load trip', ...errorContent },
      ...authErrors,
      404: { description: 'Trip not found or outside scope', ...errorContent },
    },
  });

  registry.registerPath({
    method: 'get',
    path: `${BASE}/trips/{tripId}`,
    tags: [TAGS.TRIPS],
    operationId: 'trips.get',
    ...authenticated('One trip summary.'),
    request: { params: tripParamsSchema.shape.params },
    responses: {
      200: {
        description:
          "tripId, loadCode, loadTitle (null when the load has no title), loadStatus, postingType, route, trackingState, trackingStartedAt, trackingEndedAt, vehicleId, vehicleNumber, driverId, driverName, driverPhone, customerName, plannedTonnes, origin, destination (each { id, name, city, address, lat, lng }), milestones, distanceKm, distanceKmBySource, fraudFlags, position, routeStatus, promisedDeliveryAt, route { kind, version, distanceKm, durationMin } | null, coveredKm | null, eta | null, ewayBillNumber | null, ewayBillExpiresAt | null, driverChanges (created trips: [{ changedAt, fromPhone, toPhone, fromName, toName, position { lat, lng, recordedAt } | null }], oldest first; position = the truck's last point at or before the change)",
      },
      400: { description: 'Validation failed', ...errorContent },
      ...authErrors,
      404: { description: 'Trip not found or outside scope', ...errorContent },
    },
  });

  registry.registerPath({
    method: 'get',
    path: `${BASE}/trips/summary`,
    tags: [TAGS.TRIPS],
    operationId: 'trips.summary',
    ...authenticated(
      'Header counters over active trips: onTheRoad, runningLate (ETA past promised), notTracked (no position for the trip). "At a gate" is not available until geofences exist.',
    ),
    responses: {
      200: { description: '{ onTheRoad, runningLate, notTracked }' },
      ...authErrors,
    },
  });

  registry.registerPath({
    method: 'get',
    path: `${BASE}/trips/{tripId}/route`,
    tags: [TAGS.TRIPS],
    operationId: 'trips.route',
    ...authenticated(
      'The route in force for the trip (planned, or the approved alternate) as a Google encoded polyline, for drawing the planned route.',
    ),
    request: { params: tripParamsSchema.shape.params },
    responses: {
      200: {
        description:
          '{ tripId, routeStatus, route { kind, version, distanceKm, durationMin } | null, encoding, polyline, approach { distanceKm, durationMin, encoding, polyline, startAddress } | null } — route is null until planned; routeStatus says why. approach is the display-only leg from the first tracked point to the loading point (null until planned, or when the truck started at the plant)',
      },
      400: { description: 'Validation failed', ...errorContent },
      ...authErrors,
      404: { description: 'Trip not found or outside scope', ...errorContent },
    },
  });

  registry.registerPath({
    method: 'get',
    path: `${BASE}/trips/{tripId}/track`,
    tags: [TAGS.TRIPS],
    operationId: 'trips.track',
    ...authenticated(
      'The trip’s path. Default is a server-simplified Google encoded polyline (precision 5); `format=points` (requires `resolution=full`) returns time-ordered points for playback, up to 20,000.',
    ),
    request: {
      params: tripTrackSchema.shape.params,
      query: tripTrackSchema.shape.query,
    },
    responses: {
      200: {
        description:
          'Polyline { encoding, polyline, pointCount, firstAt, lastAt, resolution } or { points: [{ t, lat, lng, speedKmh, heading, source, motion }], truncated }',
      },
      400: {
        description: 'Validation failed, or format=points without resolution=full',
        ...errorContent,
      },
      ...authErrors,
      404: { description: 'Trip not found or outside scope', ...errorContent },
    },
  });

  registry.registerPath({
    method: 'get',
    path: `${BASE}/trips/{tripId}/fastag`,
    tags: [TAGS.TRIPS],
    operationId: 'trips.fastag',
    ...authenticated(
      'FASTag toll plazas the trip’s truck crossed from truck assignment to delivery, oldest first (collected from ULIP).',
    ),
    request: { params: tripParamsSchema.shape.params },
    responses: {
      200: {
        description:
          '{ tripId, count, truncated, crossings: [{ seqNo, vehicleNumber, crossedAt, tollPlaza: { name, lat, lng }, laneDirection, vehicleType }] }',
      },
      ...authErrors,
      404: { description: 'Trip not found or outside scope', ...errorContent },
    },
  });
}
