import { randomUUID } from 'crypto';
import type Redis from 'ioredis';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  infraAvailable,
  silentLogger,
  testDataSource,
  testRedis,
  truncateTrackingTables,
} from '../../__tests__/support/infra';
import { seedLoad } from '../../__tests__/support/main-schema';
import { createApp } from '../../app';
import { buildContainer } from '../../composition-root';

const available = await infraAvailable();
const SECRET = 'integration-test-secret-integration-test';
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';

describe.skipIf(!available)('public share links (real Postgres + Redis)', () => {
  let ds: DataSource;
  let redis: Redis;
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    ds = await testDataSource();
    redis = testRedis();
    app = createApp(
      buildContainer({
        dataSource: ds,
        redis,
        mainRedis: redis,
        jwtSecret: SECRET,
        logger: silentLogger,
        publicTrackingBaseUrl: 'https://app.example.test/',
      }),
    );
  });
  beforeEach(async () => {
    await redis.flushdb();
    await truncateTrackingTables(ds);
  });
  afterAll(async () => {
    await redis.quit();
  });

  const token = (overrides: object = {}) =>
    jwt.sign(
      {
        id: randomUUID(),
        tenantId: TENANT_A,
        role: 'dispatch',
        permissions: ['trip.track'],
        portal: 'organization',
        purpose: 'access',
        jti: randomUUID(),
        ...overrides,
      },
      SECRET,
      { algorithm: 'HS256', expiresIn: 900 },
    );
  const auth = (req: request.Test, t = token()) => req.set('Authorization', `Bearer ${t}`);
  const tokenOf = (url: string) => url.split('/track/')[1];

  it('creates a link a logged-out visitor can open, without driver or customer data', async () => {
    const { loadId } = await seedLoad(ds, {
      tenantId: TENANT_A,
      status: 'in_transit_unloading',
      driverName: 'Ravi Kumar',
      driverNumber: '9876543210',
      customerName: 'ACME Ltd',
    });

    const created = await auth(request(app).post(`/v1/trips/${loadId}/share-links`));
    expect(created.status).toBe(201);
    expect(created.body.data.url).toMatch(
      /^https:\/\/app\.example\.test\/track\/[A-Za-z0-9_-]{43}$/,
    );

    // The same active link comes back on a second click.
    const again = await auth(request(app).post(`/v1/trips/${loadId}/share-links`));
    expect(again.body.data.id).toBe(created.body.data.id);

    const opened = await request(app).get(`/v1/public/track/${tokenOf(created.body.data.url)}`);
    expect(opened.status).toBe(200);
    expect(opened.headers['cache-control']).toBe('public, max-age=10');
    expect(opened.body.data).toMatchObject({ trackingState: 'active', linkExpiresAt: null });
    const body = JSON.stringify(opened.body);
    for (const secret of ['Ravi Kumar', '9876543210', 'ACME Ltd']) {
      expect(body).not.toContain(secret);
    }

    for (const path of ['route', 'track']) {
      const res = await request(app).get(
        `/v1/public/track/${tokenOf(created.body.data.url)}/${path}`,
      );
      expect(res.status).toBe(200);
    }
  });

  it('stops working once revoked, even while the view is cached', async () => {
    const { loadId } = await seedLoad(ds, { tenantId: TENANT_A, status: 'in_transit_unloading' });
    const link = (await auth(request(app).post(`/v1/trips/${loadId}/share-links`))).body.data;
    expect((await request(app).get(`/v1/public/track/${tokenOf(link.url)}`)).status).toBe(200);

    const revoked = await auth(request(app).delete(`/v1/share-links/${link.id}`));
    expect(revoked.status).toBe(200);
    expect(revoked.body.data.active).toBe(false);

    expect((await request(app).get(`/v1/public/track/${tokenOf(link.url)}`)).status).toBe(404);
    // A new link can be made after a revoke.
    const fresh = (await auth(request(app).post(`/v1/trips/${loadId}/share-links`))).body.data;
    expect(fresh.id).not.toBe(link.id);
  });

  it('expires 24 h after the trip ends', async () => {
    const recent = await seedLoad(ds, {
      tenantId: TENANT_A,
      status: 'delivered_ok',
      deliveredAt: new Date(Date.now() - 2 * 3_600_000),
    });
    const link = (await auth(request(app).post(`/v1/trips/${recent.loadId}/share-links`))).body
      .data;
    const ok = await request(app).get(`/v1/public/track/${tokenOf(link.url)}`);
    expect(ok.status).toBe(200);
    expect(ok.body.data.linkExpiresAt).not.toBeNull();

    // Link made in time, trip delivered more than 24 h ago by the time it's opened.
    await ds.query(
      `UPDATE loads.loads SET delivered_at = now() - interval '25 hours' WHERE id = $1`,
      [recent.loadId],
    );
    await redis.flushdb();
    expect((await request(app).get(`/v1/public/track/${tokenOf(link.url)}`)).status).toBe(410);

    // No new link for a trip that ended long ago.
    expect((await auth(request(app).post(`/v1/trips/${recent.loadId}/share-links`))).status).toBe(
      409,
    );
  });

  it('keeps links tenant-scoped and needs trip.track', async () => {
    const { loadId } = await seedLoad(ds, { tenantId: TENANT_A, status: 'in_transit_unloading' });
    expect(
      (
        await auth(
          request(app).post(`/v1/trips/${loadId}/share-links`),
          token({ tenantId: TENANT_B }),
        )
      ).status,
    ).toBe(404);
    expect(
      (await auth(request(app).post(`/v1/trips/${loadId}/share-links`), token({ permissions: [] })))
        .status,
    ).toBe(403);
    expect((await request(app).post(`/v1/trips/${loadId}/share-links`)).status).toBe(401);
  });

  it('rejects malformed and unknown tokens', async () => {
    expect((await request(app).get('/v1/public/track/not-a-token')).status).toBe(400);
    expect((await request(app).get(`/v1/public/track/${'a'.repeat(43)}`)).status).toBe(404);
  });

  it('rate-limits a client to 60 requests a minute', async () => {
    const unknown = 'b'.repeat(43);
    for (let i = 0; i < 60; i++) {
      expect((await request(app).get(`/v1/public/track/${unknown}`)).status).toBe(404);
    }
    expect((await request(app).get(`/v1/public/track/${unknown}`)).status).toBe(429);
  });
});
