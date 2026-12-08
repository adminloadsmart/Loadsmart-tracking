import type { Router } from 'express';
import type Redis from 'ioredis';
import { DataSource } from 'typeorm';
import type { AddressResolver } from '../geocoding';
import { GoogleGeocoder } from '../routes/google.client';
import { VehicleStateStore } from '../processing/vehicle-state.store';
import { RedisSimEtas } from '../ingest-sim/sim-eta';
import { readLiveEta } from './live-eta';
import { PublicTrackingController } from './public-tracking.controller';
import { createPublicTrackingRoutes } from './public-tracking.routes';
import { TrackingApiController } from './tracking-api.controller';
import { TrackingApiRepository } from './tracking-api.repository';
import { createTrackingApiRoutes } from './tracking-api.routes';
import { TrackingApiService } from './tracking-api.service';

export function createTrackingApiModule(
  dataSource: DataSource,
  redis: Redis,
  addresses?: AddressResolver,
  /** Geocodes a master place saved without a pin (Create trip / Edit tracking). */
  googleMapsApiKey?: string,
) {
  const simEtas = new RedisSimEtas(redis);
  const service = new TrackingApiService(
    new TrackingApiRepository(dataSource),
    new VehicleStateStore(redis),
    (tripId) => readLiveEta(redis, tripId),
    addresses,
    googleMapsApiKey ? new GoogleGeocoder(googleMapsApiKey) : null,
    (tripId) => simEtas.read(tripId),
  );
  return { service, router: createTrackingApiRoutes(new TrackingApiController(service)) };
}

/** The public tracking link router (GET /track/:code), signed with the backend's secret. */
export function createPublicTrackingRouter(
  service: Pick<TrackingApiService, 'publicTrip'>,
  secret: string,
): Router {
  return createPublicTrackingRoutes(new PublicTrackingController(service, secret));
}

export { toPositionView } from './tracking-api.service';
export type { PositionView } from './tracking-api.service';
