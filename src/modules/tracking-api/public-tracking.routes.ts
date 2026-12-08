import { Router } from 'express';
import { PublicTrackingController } from './public-tracking.controller';

/** Mounted at /v1/public with no auth: GET /track/:code. */
export function createPublicTrackingRoutes(controller: PublicTrackingController): Router {
  const router = Router();
  router.get('/track/:code', controller.track);
  return router;
}
