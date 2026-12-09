import { randomBytes } from 'crypto';
import type Redis from 'ioredis';
import { hasPermission, type StaffIdentity, type TenantScope } from '../../shared/auth/staff-token';
import { AppError, AuthorizationError, ConflictError, NotFoundError } from '../../shared/errors';
import type { TrackingApiRepository, TripRow } from '../tracking-api/tracking-api.repository';
import type { TrackingApiService } from '../tracking-api/tracking-api.service';
import type { ShareLinkRow, ShareLinksRepository } from './share-links.repository';

/** Who may create and revoke public links: the same staff who work the live trips. */
export const SHARE_LINK_PERMISSION = 'trip.track';

/** A public link keeps working this long after the trip's tracking ends. */
export const SHARE_LINK_GRACE_MS = 24 * 3_600_000;

/** Public responses are cached this long; the page polls every ~15 s. */
export const PUBLIC_CACHE_TTL_S = 10;

const PUBLIC_KINDS = ['view', 'route', 'track'] as const;
type PublicKind = (typeof PUBLIC_KINDS)[number];

export class LinkExpiredError extends AppError {
  constructor() {
    super('Tracking for this trip has ended', 410, 'LINK_EXPIRED');
  }
}

const cacheKey = (token: string, kind: PublicKind) => `share:${kind}:${token}`;

/** A trip as TrackingApiService.trip returns it. */
type TripDetail = Awaited<ReturnType<TrackingApiService['trip']>>;

/** When a link to this trip stops working; null while the trip is still tracked. */
export function linkExpiresAt(
  trip: Pick<TripRow, 'tracking_state' | 'tracking_ended_at'>,
): Date | null {
  if (trip.tracking_state !== 'ended') return null;
  // An ended trip without an end time is treated as long over.
  if (!trip.tracking_ended_at) return new Date(0);
  return new Date(new Date(trip.tracking_ended_at).getTime() + SHARE_LINK_GRACE_MS);
}

function placeView(place: TripDetail['origin']) {
  return place
    ? { name: place.name, city: place.city, address: place.address, lat: place.lat, lng: place.lng }
    : null;
}

/**
 * What someone with the public link sees. An explicit allowlist, never a spread of the staff view:
 * no driver or transporter, customer, documents (LR, e-way bill), fraud flags, tracking source,
 * alerts or tolls.
 */
export function publicTripView(trip: TripDetail, expiresAt: Date | null) {
  return {
    code: trip.loadCode,
    status: trip.loadStatus,
    trackingState: trip.trackingState,
    outcome: trip.outcome,
    trackingStartedAt: trip.trackingStartedAt,
    trackingEndedAt: trip.trackingEndedAt,
    vehicleNumber: trip.vehicleNumber,
    origin: placeView(trip.origin),
    destination: placeView(trip.destination),
    milestones: trip.milestones,
    promisedDeliveryAt: trip.promisedDeliveryAt,
    position: trip.position && {
      lat: trip.position.lat,
      lng: trip.position.lng,
      recordedAt: trip.position.recordedAt,
      speedKmh: trip.position.speedKmh,
      heading: trip.position.heading,
      motion: trip.position.motion,
      ageSeconds: trip.position.ageSeconds,
      stale: trip.position.stale,
      address: trip.position.address,
    },
    eta: trip.eta && {
      etaAt: trip.eta.etaAt,
      promisedAt: trip.eta.promisedAt,
      projectedDelayMin: trip.eta.projectedDelayMin,
      remainingKm: trip.eta.remainingKm,
      stale: trip.eta.stale,
    },
    distanceKm: trip.distanceKm,
    routeKm: trip.route?.distanceKm ?? null,
    coveredKm: trip.coveredKm,
    linkExpiresAt: expiresAt?.toISOString() ?? null,
  };
}

export interface ShareLinkView {
  id: string;
  tripId: string;
  url: string;
  token: string;
  createdAt: string;
  createdBy: string;
  revokedAt: string | null;
  active: boolean;
}

/**
 * Public tracking links (ROADMAP Phase 10): staff create a link for a trip, anyone holding it sees
 * a reduced, read-only view of that trip. The token is the credential; the link's own tenant is
 * the scope its trip is read with.
 */
export class ShareLinksService {
  constructor(
    private readonly repository: ShareLinksRepository,
    private readonly tracking: Pick<TrackingApiService, 'trip' | 'tripRoute' | 'tripTrack'>,
    private readonly trips: Pick<TrackingApiRepository, 'findTrip'>,
    private readonly redis: Redis,
    /** Where the frontend serves the public page; a link is `${base}/track/${token}`. */
    private readonly publicBaseUrl: string,
  ) {}

  private view(row: ShareLinkRow): ShareLinkView {
    return {
      id: row.id,
      tripId: row.trip_id,
      url: `${this.publicBaseUrl.replace(/\/+$/, '')}/track/${row.token}`,
      token: row.token,
      createdAt: new Date(row.created_at).toISOString(),
      createdBy: row.created_by,
      revokedAt: row.revoked_at ? new Date(row.revoked_at).toISOString() : null,
      active: row.revoked_at === null,
    };
  }

  /** The trip's active link, or a new one. 404 for a trip out of scope, 409 once it has expired. */
  async create(scope: TenantScope, user: StaffIdentity, tripId: string): Promise<ShareLinkView> {
    if (!hasPermission(user, SHARE_LINK_PERMISSION)) {
      throw new AuthorizationError(`Requires permission ${SHARE_LINK_PERMISSION}`);
    }
    const trip = await this.requireTrip(scope, tripId);
    const expiresAt = linkExpiresAt(trip);
    if (expiresAt && expiresAt.getTime() <= Date.now()) {
      throw new ConflictError('Tracking for this trip ended more than 24 hours ago');
    }
    const existing = (await this.repository.listForTrip(scope, tripId)).find(
      (row) => row.revoked_at === null,
    );
    if (existing) return this.view(existing);
    const row = await this.repository.create({
      token: randomBytes(32).toString('base64url'),
      // The trip's own tenant (a platform admin's scope has none).
      tenantId: trip.tenant_id,
      tripId,
      createdBy: user.userId,
    });
    return this.view(row);
  }

  async list(scope: TenantScope, tripId: string): Promise<ShareLinkView[]> {
    await this.requireTrip(scope, tripId);
    return (await this.repository.listForTrip(scope, tripId)).map((row) => this.view(row));
  }

  async revoke(scope: TenantScope, user: StaffIdentity, id: string): Promise<ShareLinkView> {
    if (!hasPermission(user, SHARE_LINK_PERMISSION)) {
      throw new AuthorizationError(`Requires permission ${SHARE_LINK_PERMISSION}`);
    }
    const row = await this.repository.revoke(scope, id, user.userId);
    if (!row) throw new NotFoundError(`Share link ${id} not found`);
    // Stop serving the cached copies right away rather than for up to PUBLIC_CACHE_TTL_S.
    await this.redis.del(...PUBLIC_KINDS.map((kind) => cacheKey(row.token, kind)));
    return this.view(row);
  }

  /** The public trip view. 404 for an unknown or revoked token, 410 once the link has expired. */
  publicView(token: string) {
    return this.cached(token, 'view', async (link) => {
      const scope = { tenantId: link.tenant_id };
      const expiresAt = this.requireNotExpired(await this.requireTrip(scope, link.trip_id));
      return publicTripView(await this.tracking.trip(scope, link.trip_id), expiresAt);
    });
  }

  /** The planned route in force, for the public map (no approach leg). */
  publicRoute(token: string) {
    return this.cached(token, 'route', async (link) => {
      const scope = { tenantId: link.tenant_id };
      this.requireNotExpired(await this.requireTrip(scope, link.trip_id));
      const route = await this.tracking.tripRoute(scope, link.trip_id);
      return {
        route: route.route && {
          distanceKm: route.route.distanceKm,
          durationMin: route.route.durationMin,
        },
        encoding: route.encoding,
        polyline: route.polyline,
      };
    });
  }

  /** The path driven so far, simplified (~11 m), as one polyline. */
  publicTrack(token: string) {
    return this.cached(token, 'track', async (link) => {
      const scope = { tenantId: link.tenant_id };
      this.requireNotExpired(await this.requireTrip(scope, link.trip_id));
      const track = await this.tracking.tripTrack(scope, link.trip_id, 'medium', 'polyline', null);
      if (!('polyline' in track)) return null;
      return {
        encoding: track.encoding,
        polyline: track.polyline,
        pointCount: track.pointCount,
        firstAt: track.firstAt,
        lastAt: track.lastAt,
      };
    });
  }

  private async requireTrip(scope: TenantScope, tripId: string): Promise<TripRow> {
    const trip = await this.trips.findTrip(scope, tripId);
    if (!trip) throw new NotFoundError(`Trip ${tripId} not found`);
    return trip;
  }

  private requireNotExpired(trip: TripRow): Date | null {
    const expiresAt = linkExpiresAt(trip);
    if (expiresAt && expiresAt.getTime() <= Date.now()) throw new LinkExpiredError();
    return expiresAt;
  }

  /**
   * Serves a public response from Redis for PUBLIC_CACHE_TTL_S, so many viewers of one link cost
   * one read. Errors (404/410) are not cached.
   */
  private async cached<T>(
    token: string,
    kind: PublicKind,
    load: (link: ShareLinkRow) => Promise<T>,
  ): Promise<T> {
    const key = cacheKey(token, kind);
    const hit = await this.redis.get(key).catch(() => null);
    if (hit) return JSON.parse(hit) as T;
    const link = await this.repository.findActiveByToken(token);
    if (!link) throw new NotFoundError('This tracking link is not valid');
    const value = await load(link);
    await this.redis.set(key, JSON.stringify(value), 'EX', PUBLIC_CACHE_TTL_S).catch(() => {});
    return value;
  }
}
