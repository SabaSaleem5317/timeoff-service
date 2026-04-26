import { computeBackoffMs } from './backoff';

describe('computeBackoffMs', () => {
  it('approximately doubles per attempt within jitter window', () => {
    const a1 = computeBackoffMs(1, () => 0.5);
    const a2 = computeBackoffMs(2, () => 0.5);
    const a3 = computeBackoffMs(3, () => 0.5);
    expect(a1).toBe(2000);
    expect(a2).toBe(4000);
    expect(a3).toBe(8000);
  });

  it('caps at 60 seconds for high attempt counts', () => {
    const big = computeBackoffMs(20, () => 0.5);
    expect(big).toBeLessThanOrEqual(60_000 * 1.2);
  });

  it('applies +/-20% jitter at the bounds', () => {
    expect(computeBackoffMs(1, () => 0)).toBe(1600); // 2000 * 0.8
    expect(computeBackoffMs(1, () => 1)).toBe(2400); // 2000 * 1.2
  });

  it('returns positive integer milliseconds', () => {
    for (let attempts = 1; attempts <= 10; attempts++) {
      const ms = computeBackoffMs(attempts);
      expect(ms).toBeGreaterThan(0);
      expect(Number.isInteger(ms)).toBe(true);
    }
  });
});
