import { describe, expect, it } from 'vitest';
import { simTrackDistanceM } from './sim-distance';

const T0 = Date.parse('2026-12-01T12:00:00.000Z');
/** ~1 km of latitude in degrees. */
const KM = 1 / 111.195;
const at = (minutes: number, northKm: number) => ({
  t: T0 + minutes * 60_000,
  lat: 28.6 + northKm * KM,
  lng: 77.2,
});

describe('simTrackDistanceM', () => {
  it('adds up real moves between SIM fixes', () => {
    const km = simTrackDistanceM([at(0, 0), at(20, 15), at(40, 30), at(60, 45)]) / 1000;
    expect(km).toBeCloseTo(45, 0);
  });

  it('ignores tower jitter under 2 km, but counts slow progress once it is far enough', () => {
    // A parked truck jittering ±1 km, then 0.8 km per fix: 2.4 km counted at the third step.
    const parked = simTrackDistanceM([at(0, 0), at(20, 1), at(40, -0.5), at(60, 0.9)]);
    expect(parked).toBe(0);
    const slow = simTrackDistanceM([at(0, 0), at(20, 0.8), at(40, 1.6), at(60, 2.4)]) / 1000;
    expect(slow).toBeCloseTo(2.4, 1);
  });

  it('skips a tower jump that implies an impossible speed, keeping the anchor', () => {
    // 60 km in 20 min (180 km/h) is a jump; the truck is back on its line at the next fix.
    const km = simTrackDistanceM([at(0, 0), at(20, 60), at(40, 20)]) / 1000;
    expect(km).toBeCloseTo(20, 0);
  });

  it('is 0 for fewer than two fixes and sorts by time', () => {
    expect(simTrackDistanceM([])).toBe(0);
    expect(simTrackDistanceM([at(0, 0)])).toBe(0);
    expect(simTrackDistanceM([at(40, 30), at(0, 0), at(20, 15)]) / 1000).toBeCloseTo(30, 0);
  });
});
