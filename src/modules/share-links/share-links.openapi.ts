import { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { API_VERSION_PREFIX } from '../../shared/constants/api';
import { authenticated, authErrors, errorContent, TAGS } from '../../shared/openapi/core';
import {
  publicTokenSchema,
  shareLinkParamsSchema,
  shareLinkTripParamsSchema,
} from './share-links.validators';

const BASE = API_VERSION_PREFIX;
const LINK_FIELDS = 'id, tripId, url, token, createdAt, createdBy, revokedAt, active';
const publicErrors = {
  400: { description: 'Malformed token', ...errorContent },
  404: { description: 'Unknown or revoked link', ...errorContent },
  410: { description: 'Link expired (24 h after the trip ended)', ...errorContent },
  429: { description: 'Rate limited (per IP / per link)', ...errorContent },
};

export function registerShareLinksOpenApi(registry: OpenAPIRegistry): void {
  registry.registerPath({
    method: 'post',
    path: `${BASE}/trips/{tripId}/share-links`,
    tags: [TAGS.SHARE_LINKS],
    operationId: 'shareLinks.create',
    ...authenticated(
      "Returns the trip's active public link, creating one if there is none. Needs `trip.track`.",
    ),
    request: { params: shareLinkTripParamsSchema.shape.params },
    responses: {
      201: { description: `The link: ${LINK_FIELDS}` },
      404: { description: 'Trip not found in scope', ...errorContent },
      409: { description: 'Trip ended more than 24 h ago', ...errorContent },
      ...authErrors,
    },
  });
  registry.registerPath({
    method: 'get',
    path: `${BASE}/trips/{tripId}/share-links`,
    tags: [TAGS.SHARE_LINKS],
    operationId: 'shareLinks.list',
    ...authenticated("The trip's public links, newest first, revoked ones included."),
    request: { params: shareLinkTripParamsSchema.shape.params },
    responses: {
      200: { description: `List of links: ${LINK_FIELDS}` },
      404: { description: 'Trip not found in scope', ...errorContent },
      ...authErrors,
    },
  });
  registry.registerPath({
    method: 'delete',
    path: `${BASE}/share-links/{id}`,
    tags: [TAGS.SHARE_LINKS],
    operationId: 'shareLinks.revoke',
    ...authenticated('Revokes a public link; it stops working at once. Needs `trip.track`.'),
    request: { params: shareLinkParamsSchema.shape.params },
    responses: {
      200: { description: `The revoked link: ${LINK_FIELDS}` },
      404: { description: 'Link not found in scope', ...errorContent },
      ...authErrors,
    },
  });
  for (const [suffix, operationId, description] of [
    [
      '',
      'public.trip',
      'Public trip view (no auth): code, status, vehicle number, origin/destination, milestones, position, ETA, distances. No driver, customer or document data.',
    ],
    ['/route', 'public.route', 'Public planned route polyline (no auth).'],
    ['/track', 'public.track', 'Public driven path polyline, simplified (no auth).'],
  ] as const) {
    registry.registerPath({
      method: 'get',
      path: `${BASE}/public/track/{token}${suffix}`,
      tags: [TAGS.SHARE_LINKS],
      operationId,
      description,
      request: { params: publicTokenSchema.shape.params },
      responses: { 200: { description: 'OK, cached for 10 s' }, ...publicErrors },
    });
  }
}
