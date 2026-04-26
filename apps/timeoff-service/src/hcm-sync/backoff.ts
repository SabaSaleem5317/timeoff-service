/**
 * Exponential backoff with ±20% jitter, capped at 60s.
 * attempts is the value AFTER incrementing (i.e. the first retry uses
 * attempts=1 → ~2s; second retry attempts=2 → ~4s; etc.)
 */
export function computeBackoffMs(attempts: number, jitter: () => number = Math.random): number {
  const baseMs = Math.min(1000 * 2 ** attempts, 60_000);
  const jitterFactor = 0.8 + jitter() * 0.4; // 0.8..1.2
  return Math.round(baseMs * jitterFactor);
}
