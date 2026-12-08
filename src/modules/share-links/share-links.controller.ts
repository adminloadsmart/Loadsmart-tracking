import { Request, Response } from 'express';
import { AuthenticationError } from '../../shared/errors';
import { respond } from '../../shared/responses/respond';
import { PUBLIC_CACHE_TTL_S, ShareLinksService } from './share-links.service';

function authOf(req: Request) {
  if (!req.tenantScope || !req.user) throw new AuthenticationError('Not authenticated');
  return { scope: req.tenantScope, user: req.user };
}

function sendPublic(res: Response, data: unknown) {
  res.setHeader('Cache-Control', `public, max-age=${PUBLIC_CACHE_TTL_S}`);
  // The token is in the page URL: never leak it to third parties through the Referer header.
  res.setHeader('Referrer-Policy', 'no-referrer');
  respond(res, data);
}

export class ShareLinksController {
  constructor(private readonly service: ShareLinksService) {}

  create = async (req: Request, res: Response) => {
    const { scope, user } = authOf(req);
    respond(res, await this.service.create(scope, user, String(req.params.tripId)), 201);
  };

  list = async (req: Request, res: Response) => {
    respond(res, await this.service.list(authOf(req).scope, String(req.params.tripId)));
  };

  revoke = async (req: Request, res: Response) => {
    const { scope, user } = authOf(req);
    respond(res, await this.service.revoke(scope, user, String(req.params.id)));
  };

  publicView = async (req: Request, res: Response) => {
    sendPublic(res, await this.service.publicView(String(req.params.token)));
  };

  publicRoute = async (req: Request, res: Response) => {
    sendPublic(res, await this.service.publicRoute(String(req.params.token)));
  };

  publicTrack = async (req: Request, res: Response) => {
    sendPublic(res, await this.service.publicTrack(String(req.params.token)));
  };
}
