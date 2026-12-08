import type Redis from 'ioredis';
import { DataSource } from 'typeorm';
import { TrackingApiRepository } from '../tracking-api/tracking-api.repository';
import type { TrackingApiService } from '../tracking-api/tracking-api.service';
import { ShareLinksController } from './share-links.controller';
import { ShareLinksRepository } from './share-links.repository';
import { createPublicShareRoutes, createShareLinksRoutes } from './share-links.routes';
import { ShareLinksService } from './share-links.service';

export interface ShareLinksOptions {
  /** The frontend origin that serves /track/:token. */
  publicBaseUrl: string;
  perIpPerMinute?: number;
  perTokenPerMinute?: number;
}

export function createShareLinksModule(
  dataSource: DataSource,
  redis: Redis,
  tracking: TrackingApiService,
  options: ShareLinksOptions,
) {
  const service = new ShareLinksService(
    new ShareLinksRepository(dataSource),
    tracking,
    new TrackingApiRepository(dataSource),
    redis,
    options.publicBaseUrl,
  );
  const controller = new ShareLinksController(service);
  return {
    service,
    router: createShareLinksRoutes(controller),
    publicRouter: createPublicShareRoutes(controller, redis, {
      perIpPerMinute: options.perIpPerMinute ?? 60,
      perTokenPerMinute: options.perTokenPerMinute ?? 120,
    }),
  };
}

export { linkExpiresAt, publicTripView, SHARE_LINK_GRACE_MS } from './share-links.service';
