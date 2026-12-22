/** Native collectors send global [start, end) pairs in Unix milliseconds. */
export function capturePauses(env: NodeJS.ProcessEnv = process.env): number[] {
  const raw = env.RA_CAPTURE_PAUSES;
  if (raw === undefined) return [];
  let times: unknown;
  try { times = JSON.parse(raw); } catch { /* Never echo malformed preferences. */ }
  if (!Array.isArray(times) || times.length % 2 !== 0 || times.some((t, i) =>
    !Number.isSafeInteger(t) || t < 0 || (i > 0 && (t < times[i - 1] || (i % 2 === 1 && t === times[i - 1]))))) {
    throw new Error("Invalid capture pauses");
  }
  return times;
}

/** Number of boundaries at or before at. Odd periods are paused. */
export function capturePeriod(times: readonly number[] | undefined, at: number): number {
  if (!times?.length) return 0;
  let lo = 0, hi = times.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (times[mid]! <= at) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
