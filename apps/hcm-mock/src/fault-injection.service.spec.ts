import { FaultInjectionService } from './fault-injection.service';

describe('FaultInjectionService', () => {
  let svc: FaultInjectionService;

  beforeEach(() => {
    svc = new FaultInjectionService();
  });

  it('returns NONE when no faults are scheduled', () => {
    expect(svc.consume()).toEqual({ kind: 'NONE' });
  });

  describe('silent-success', () => {
    it('consumes scheduled silent-success decisions', () => {
      svc.scheduleSilentSuccess(2);
      expect(svc.consume()).toEqual({ kind: 'SILENT_SUCCESS' });
      expect(svc.consume()).toEqual({ kind: 'SILENT_SUCCESS' });
      expect(svc.consume()).toEqual({ kind: 'NONE' });
    });

    it('decrements silent-success count after each consume', () => {
      svc.scheduleSilentSuccess(3);
      svc.consume();
      expect(svc.snapshot().silentSuccess).toBe(2);
    });
  });

  describe('http-error', () => {
    it('consumes scheduled http-error decisions with the right status', () => {
      svc.scheduleHttpError(2, 503);
      expect(svc.consume()).toEqual({ kind: 'HTTP_ERROR', status: 503 });
      expect(svc.consume()).toEqual({ kind: 'HTTP_ERROR', status: 503 });
      expect(svc.consume()).toEqual({ kind: 'NONE' });
    });

    it('clears the http-error config when count reaches zero', () => {
      svc.scheduleHttpError(1, 500);
      svc.consume();
      expect(svc.snapshot().httpError).toBeNull();
    });

    it('aggregates same-status http-error schedules', () => {
      svc.scheduleHttpError(1, 503);
      svc.scheduleHttpError(2, 503);
      expect(svc.snapshot().httpError).toEqual({ count: 3, status: 503 });
    });

    it('replaces http-error config when status differs', () => {
      svc.scheduleHttpError(1, 503);
      svc.scheduleHttpError(2, 500);
      expect(svc.snapshot().httpError).toEqual({ count: 2, status: 500 });
    });
  });

  describe('precedence', () => {
    it('prefers network-drop over silent-success', () => {
      svc.scheduleSilentSuccess(1);
      svc.scheduleNetworkDrop(1);
      expect(svc.consume()).toEqual({ kind: 'NETWORK_DROP' });
      expect(svc.consume()).toEqual({ kind: 'SILENT_SUCCESS' });
    });

    it('prefers silent-success over http-error', () => {
      svc.scheduleSilentSuccess(1);
      svc.scheduleHttpError(1, 500);
      expect(svc.consume()).toEqual({ kind: 'SILENT_SUCCESS' });
      expect(svc.consume()).toEqual({ kind: 'HTTP_ERROR', status: 500 });
    });
  });

  describe('slow', () => {
    it('returns 0 delay when no slow is scheduled', () => {
      expect(svc.consumeSlowDelay()).toBe(0);
    });

    it('returns the configured delay and decrements count', () => {
      svc.scheduleSlow(2, 250);
      expect(svc.consumeSlowDelay()).toBe(250);
      expect(svc.snapshot().slow).toEqual({ count: 1, delayMs: 250 });
    });

    it('clears slow config when count reaches zero', () => {
      svc.scheduleSlow(1, 100);
      svc.consumeSlowDelay();
      expect(svc.snapshot().slow).toBeNull();
    });
  });

  describe('reset', () => {
    it('clears all configured faults', () => {
      svc.scheduleSilentSuccess(5);
      svc.scheduleHttpError(2, 500);
      svc.scheduleSlow(3, 100);
      svc.scheduleNetworkDrop(1);
      svc.reset();
      expect(svc.snapshot()).toEqual({
        silentSuccess: 0,
        httpError: null,
        slow: null,
        networkDrop: 0,
      });
    });
  });
});
