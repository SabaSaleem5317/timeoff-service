/**
 * Calendar-day arithmetic. The TRD pins units as calendar days for this
 * iteration (TRD §9.7). All inputs are ISO `YYYY-MM-DD` (or ISO 8601 with
 * time, which we coerce to date-only).
 *
 * Pure functions — no I/O, no time-of-day surprises. Always inclusive of
 * both endpoints, so a 1-day request has start === end.
 */

const DAY_MS = 86_400_000;

/** Coerce an ISO string to a `YYYY-MM-DD` date-only string in UTC. */
export function toDateOnly(iso: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) {
    throw new RangeError(`Invalid ISO date: ${iso}`);
  }
  return parsed.toISOString().slice(0, 10);
}

/** Inclusive day count between two ISO dates. start <= end required. */
export function calendarDaysInclusive(startIso: string, endIso: string): number {
  const start = new Date(`${toDateOnly(startIso)}T00:00:00Z`).getTime();
  const end = new Date(`${toDateOnly(endIso)}T00:00:00Z`).getTime();
  if (end < start) {
    throw new RangeError(`endDate (${endIso}) is before startDate (${startIso})`);
  }
  return Math.round((end - start) / DAY_MS) + 1;
}

/** True if [aStart..aEnd] and [bStart..bEnd] (both inclusive) share any day. */
export function rangesOverlap(
  aStart: string,
  aEnd: string,
  bStart: string,
  bEnd: string,
): boolean {
  const aS = toDateOnly(aStart);
  const aE = toDateOnly(aEnd);
  const bS = toDateOnly(bStart);
  const bE = toDateOnly(bEnd);
  return aS <= bE && bS <= aE;
}

/** True iff `iso` is strictly before today (UTC). today itself is allowed. */
export function isInThePast(iso: string, today: Date = new Date()): boolean {
  const dateOnly = toDateOnly(iso);
  const todayOnly = today.toISOString().slice(0, 10);
  return dateOnly < todayOnly;
}
