import { Request, Response } from 'express';
import { NotFoundError } from '../../shared/errors';
import { respond } from '../../shared/responses/respond';
import { loadIdOfTrackingCode } from '../../shared/utils/tracking-link';
import type { TrackingApiService } from './tracking-api.service';

/**
 * The public tracking link (Tracking Scope of Work §2 step 8, §4): no login, the code is the
 * load id signed by the main backend (shared/utils/tracking-link.ts). A bad or forged code is a
 * plain 404. Cached 10 s, so a shared link can't hammer the service.
 */
export class PublicTrackingController {
  constructor(
    private readonly service: Pick<TrackingApiService, 'publicTrip'>,
    private readonly secret: string,
  ) {}

  track = async (req: Request, res: Response) => {
    const tripId = loadIdOfTrackingCode(String(req.params.code), this.secret);
    if (!tripId) throw new NotFoundError('This tracking link is not valid');
    const trip = await this.service.publicTrip(tripId);
    res.set('Cache-Control', 'public, max-age=10');
    respond(res, trip);
  };
}
