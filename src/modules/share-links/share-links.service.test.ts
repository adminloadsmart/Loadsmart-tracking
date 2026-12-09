import { describe, expect, it } from 'vitest';
import { linkExpiresAt, publicTripView, SHARE_LINK_GRACE_MS } from './share-links.service';

/** A staff trip view with every sensitive field filled in, to prove none of them leak. */
const staffTrip = {
  tripId: 't-1',
  loadCode: 'LD-42',
  loadTitle: 'Steel coils',
  loadStatus: 'in_transit_unloading',
  postingType: 'own_fleet',
  route: 'own_fleet',
  trackingState: 'active',
  trackingStartedAt: '2026-12-01T00:00:00.000Z',
  trackingSource: 'sim',
  outcome: null,
  lrNumber: 'LR-1',
  vehicleVerified: true,
  trackingEndedAt: null,
  vehicleId: 'v-1',
  vehicleNumber: 'MH12AB1234',
  driverId: 'd-1',
  driverName: 'Ravi Kumar',
  driverPhone: '9876543210',
  customerName: 'ACME Ltd',
  customerId: 'c-1',
  transporterName: 'Speedy',
  transporterPhone: '9000000000',
  driverLicenceNumber: 'GJ04',
  plannedTonnes: 20,
  origin: { id: 'p-1', name: 'Plant', city: 'Delhi', address: 'Plot 1', lat: 28.6, lng: 77.2 },
  destination: { id: 'p-2', name: 'Depot', city: 'Pune', address: 'NH 48', lat: 18.5, lng: 73.8 },
  milestones: { loaded: '2026-12-01T01:00:00.000Z' },
  promisedDeliveryAt: '2026-12-03T00:00:00.000Z',
  ewayBillNumber: '3310',
  ewayBillExpiresAt: null,
  trackingOnly: false,
  distanceKm: 120.5,
  distanceKmBySource: { sim: 120.5 },
  fraudFlags: ['gps_jump'],
  position: {
    lat: 21,
    lng: 75,
    recordedAt: '2026-12-02T00:00:00.000Z',
    source: 'sim',
    speedKmh: 40,
    heading: 90,
    motion: 'moving',
    ageSeconds: 30,
    stale: false,
    address: 'NH 48',
  },
  routeStatus: 'planned',
  route: { kind: 'planned', version: 1, distanceKm: 1400, durationMin: 1500 },
  coveredKm: 300,
  eta: {
    etaAt: '2026-12-03T02:00:00.000Z',
    promisedAt: '2026-12-03T00:00:00.000Z',
    projectedDelayMin: 120,
    remainingKm: 1100,
    speedKmh: 45,
    basis: 'observed',
    paceFactor: 1.2,
    stage: null,
    stale: false,
    evaluatedAt: '2026-12-02T00:00:00.000Z',
  },
  driverChanges: [{ fromPhone: '9111111111', toPhone: '9876543210' }],
};

describe('publicTripView', () => {
  const view = publicTripView(staffTrip as never, null);
  const json = JSON.stringify(view);

  it('never carries driver, customer, document or internal tracking data', () => {
    for (const secret of [
      'Ravi Kumar',
      '9876543210',
      '9000000000',
      '9111111111',
      'ACME Ltd',
      'Speedy',
      'GJ04',
      'LR-1',
      '3310',
      'gps_jump',
      'd-1',
      'v-1',
      'c-1',
      'p-1',
    ]) {
      expect(json).not.toContain(secret);
    }
    for (const key of ['source', 'trackingSource', 'fraudFlags', 'driverChanges', 'paceFactor']) {
      expect(json).not.toContain(`"${key}"`);
    }
  });

  it('shows where the truck is, where it goes and when it arrives', () => {
    expect(view).toMatchObject({
      code: 'LD-42',
      vehicleNumber: 'MH12AB1234',
      origin: { name: 'Plant', city: 'Delhi' },
      destination: { name: 'Depot', city: 'Pune' },
      position: { lat: 21, lng: 75, address: 'NH 48', stale: false },
      eta: { etaAt: '2026-12-03T02:00:00.000Z', projectedDelayMin: 120 },
      routeKm: 1400,
      coveredKm: 300,
      linkExpiresAt: null,
    });
  });
});

describe('linkExpiresAt', () => {
  it('is open-ended while the trip is tracked', () => {
    expect(linkExpiresAt({ tracking_state: 'active', tracking_ended_at: null })).toBeNull();
    expect(linkExpiresAt({ tracking_state: 'pending', tracking_ended_at: null })).toBeNull();
  });

  it('ends 24 h after tracking ends', () => {
    const endedAt = new Date('2026-12-01T10:00:00.000Z');
    expect(linkExpiresAt({ tracking_state: 'ended', tracking_ended_at: endedAt })?.getTime()).toBe(
      endedAt.getTime() + SHARE_LINK_GRACE_MS,
    );
  });

  it('treats an ended trip without an end time as expired', () => {
    expect(linkExpiresAt({ tracking_state: 'ended', tracking_ended_at: null })?.getTime()).toBe(0);
  });
});
