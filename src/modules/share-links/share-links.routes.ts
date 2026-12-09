import { Router } from 'express';
import type Redis from 'ioredis';
import { createRateLimit } from '../../shared/middleware/ip-rate-limit.middleware';
import { validate } from '../../shared/middleware/validate.middleware';
import { ShareLinksController } from './share-links.controller';
import {
  publicTokenSchema,
  shareLinkParamsSchema,
  shareLinkTripParamsSchema,
} from './share-links.validators';

/** Mounted at /v1 behind staff auth (see app.ts): create, list and revoke a trip's links. */
export function createShareLinksRoutes(controller: ShareLinksController): Router {
  const router = Router();
  router.post('/trips/:tripId/share-links', validate(shareLinkTripParamsSchema), controller.create);
  router.get('/trips/:tripId/share-links', validate(shareLinkTripParamsSchema), controller.list);
  router.delete('/share-links/:id', validate(shareLinkParamsSchema), controller.revoke);
  return router;
}

/**
 * Mounted at /v1/public with NO auth (see app.ts): the page behind a public tracking link. The
 * token in the URL is the only credential. Rate-limited per IP and per token, cached for 10 s.
 */
export function createPublicShareRoutes(
  controller: ShareLinksController,
  redis: Redis,
  limits: { perIpPerMinute: number; perTokenPerMinute: number },
): Router {
  const router = Router();
  const guards = [
    createRateLimit({
      redis,
      keyPrefix: 'share:ip',
      limit: limits.perIpPerMinute,
      windowSeconds: 60,
    }),
    validate(publicTokenSchema),
    createRateLimit({
      redis,
      keyPrefix: 'share:token',
      limit: limits.perTokenPerMinute,
      windowSeconds: 60,
      keyOf: (req) => String(req.params.token),
    }),
  ];
  router.get('/track/:token', ...guards, controller.publicView);
  router.get('/track/:token/route', ...guards, controller.publicRoute);
  router.get('/track/:token/track', ...guards, controller.publicTrack);
  return router;
}
