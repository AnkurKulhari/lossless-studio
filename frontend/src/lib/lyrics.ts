import type { LyricLine } from "../api/types";

/** Index of the last line whose start time is <= t, or -1 before the first line. Lines are sorted. */
export function activeLineIndex(lines: readonly LyricLine[], t: number): number {
  let lo = 0;
  let hi = lines.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if ((lines[mid]!.time_s ?? Infinity) <= t) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found;
}
