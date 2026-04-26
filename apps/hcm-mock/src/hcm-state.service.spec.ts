import { HcmStateService } from './hcm-state.service';

describe('HcmStateService', () => {
  let svc: HcmStateService;

  beforeEach(() => {
    svc = new HcmStateService();
  });

  describe('balances', () => {
    it('returns undefined for an unknown balance', () => {
      expect(svc.getBalance('E1', 'US')).toBeUndefined();
    });

    it('round-trips a set/get', () => {
      svc.setBalance('E1', 'US', 10);
      expect(svc.getBalance('E1', 'US')?.accruedDays).toBe(10);
    });

    it('lists all stored balances', () => {
      svc.setBalance('E1', 'US', 10);
      svc.setBalance('E2', 'UK', 8);
      expect(svc.listBalances()).toHaveLength(2);
    });

    it('reset clears everything', () => {
      svc.setBalance('E1', 'US', 10);
      svc.recordIdempotency('k', 200, { ok: true });
      svc.reset();
      expect(svc.getBalance('E1', 'US')).toBeUndefined();
      expect(svc.getIdempotency('k')).toBeUndefined();
    });
  });

  describe('applyDeduct', () => {
    it('returns null when the balance does not exist', () => {
      expect(svc.applyDeduct('E1', 'US', 1)).toBeNull();
    });

    it('returns insufficient marker when days > accrued', () => {
      svc.setBalance('E1', 'US', 2);
      const res = svc.applyDeduct('E1', 'US', 5);
      expect(res).not.toBeNull();
      expect(res && 'insufficient' in res).toBe(true);
      expect(svc.getBalance('E1', 'US')?.accruedDays).toBe(2);
    });

    it('decrements accrued and returns the new balance on success', () => {
      svc.setBalance('E1', 'US', 10);
      const res = svc.applyDeduct('E1', 'US', 3);
      expect(res).not.toBeNull();
      expect(res && !('insufficient' in res) && res.accruedDays).toBe(7);
      expect(svc.getBalance('E1', 'US')?.accruedDays).toBe(7);
    });

    it('allows deducting exactly the available amount', () => {
      svc.setBalance('E1', 'US', 5);
      const res = svc.applyDeduct('E1', 'US', 5);
      expect(res && !('insufficient' in res) && res.accruedDays).toBe(0);
    });
  });

  describe('addDays', () => {
    it('creates a new balance row when none exists', () => {
      const res = svc.addDays('E1', 'US', 5);
      expect(res.accruedDays).toBe(5);
      expect(svc.getBalance('E1', 'US')?.accruedDays).toBe(5);
    });

    it('adds to an existing balance', () => {
      svc.setBalance('E1', 'US', 10);
      svc.addDays('E1', 'US', 3);
      expect(svc.getBalance('E1', 'US')?.accruedDays).toBe(13);
    });
  });

  describe('idempotency store', () => {
    it('returns undefined for an unknown key', () => {
      expect(svc.getIdempotency('nope')).toBeUndefined();
    });

    it('round-trips a recorded response', () => {
      svc.recordIdempotency('k', 200, { hello: 'world' });
      expect(svc.getIdempotency('k')).toEqual({ status: 200, body: { hello: 'world' } });
    });
  });
});
