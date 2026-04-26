import { calendarDaysInclusive, isInThePast, rangesOverlap, toDateOnly } from './date-utils';

describe('date-utils', () => {
  describe('toDateOnly', () => {
    it('truncates an ISO timestamp to date-only', () => {
      expect(toDateOnly('2026-04-25T13:45:00Z')).toBe('2026-04-25');
    });

    it('keeps a date-only string unchanged', () => {
      expect(toDateOnly('2026-04-25')).toBe('2026-04-25');
    });

    it('throws on a malformed input', () => {
      expect(() => toDateOnly('not-a-date')).toThrow();
    });
  });

  describe('calendarDaysInclusive', () => {
    it('returns 1 for the same day', () => {
      expect(calendarDaysInclusive('2026-06-01', '2026-06-01')).toBe(1);
    });

    it('returns 5 for a Mon-Fri range', () => {
      expect(calendarDaysInclusive('2026-06-01', '2026-06-05')).toBe(5);
    });

    it('counts a 2-day range as 2', () => {
      expect(calendarDaysInclusive('2026-06-01', '2026-06-02')).toBe(2);
    });

    it('throws when end < start', () => {
      expect(() => calendarDaysInclusive('2026-06-05', '2026-06-01')).toThrow();
    });

    it('handles cross-year ranges', () => {
      expect(calendarDaysInclusive('2026-12-30', '2027-01-02')).toBe(4);
    });
  });

  describe('rangesOverlap', () => {
    it('returns true when one range fully contains another', () => {
      expect(rangesOverlap('2026-06-01', '2026-06-10', '2026-06-03', '2026-06-05')).toBe(true);
    });

    it('returns true on a single day of overlap (boundary)', () => {
      expect(rangesOverlap('2026-06-01', '2026-06-05', '2026-06-05', '2026-06-10')).toBe(true);
    });

    it('returns false for adjacent non-overlapping ranges', () => {
      expect(rangesOverlap('2026-06-01', '2026-06-04', '2026-06-05', '2026-06-10')).toBe(false);
    });

    it('returns false for clearly separate ranges', () => {
      expect(rangesOverlap('2026-06-01', '2026-06-05', '2027-01-01', '2027-01-05')).toBe(false);
    });
  });

  describe('isInThePast', () => {
    it('returns true for a date strictly before today', () => {
      expect(isInThePast('2024-01-01', new Date('2026-04-25T00:00:00Z'))).toBe(true);
    });

    it('returns false for today itself', () => {
      expect(isInThePast('2026-04-25', new Date('2026-04-25T00:00:00Z'))).toBe(false);
    });

    it('returns false for a date in the future', () => {
      expect(isInThePast('2030-01-01', new Date('2026-04-25T00:00:00Z'))).toBe(false);
    });
  });
});
