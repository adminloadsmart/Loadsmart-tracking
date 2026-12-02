import { haversineMeters } from './geo';

/** A SIM fix is a cell-tower position, often 1-2 km off: smaller moves are noise, not travel. */
export const SIM_MIN_MOVE_M = 2_000;
/** A move faster than a loaded truck drives is a jump between towers, not travel. */
export const SIM_MAX_SPEED_KMH = 100;

export interface TimedPoint {
  /** epoch ms */
  t: number;
  lat: number;
  lng: number;
}

/**
 * Distance a truck tracked by SIM has driven, from its fixes in time order. The pipeline adds up
 * no SIM distance (a tower position is too coarse for fix-to-fix sums), so this filtered sum is
 * what a SIM-only trip has for "km covered" when it has no planned route:
 *  - a move counts only once it leaves SIM_MIN_MOVE_M around the last counted fix (the anchor),
 *    so slow real progress is still counted once it is far enough;
 *  - a move implying more than SIM_MAX_SPEED_KMH is a tower jump: the fix is skipped and the
 *    anchor stays.
 * Straight lines between fixes, so it reads a little under the road distance.
 */
export function simTrackDistanceM(points: readonly TimedPoint[]): number {
  const ordered = [...points].sort((a, b) => a.t - b.t);
  let anchor = ordered[0];
  let total = 0;
  for (const point of ordered.slice(1)) {
    const moveM = haversineMeters(anchor, point);
    if (moveM < SIM_MIN_MOVE_M) continue;
    const hours = (point.t - anchor.t) / 3_600_000;
    if (hours <= 0 || moveM / 1000 / hours > SIM_MAX_SPEED_KMH) continue;
    total += moveM;
    anchor = point;
  }
  return total;
}
