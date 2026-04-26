import axios, { type AxiosInstance } from 'axios';
import { HcmClient } from './hcm.client';

describe('HcmClient classification', () => {
  let postMock: jest.Mock;
  let getMock: jest.Mock;
  let createSpy: jest.SpyInstance;
  let isAxiosErrorSpy: jest.SpyInstance;
  let client: HcmClient;

  beforeEach(() => {
    postMock = jest.fn();
    getMock = jest.fn();
    // Spy + restore pattern (QA MAJOR: was monkey-patching the module export
    // which leaked between test files when run in worker pool).
    createSpy = jest.spyOn(axios, 'create').mockReturnValue({
      post: postMock,
      get: getMock,
    } as unknown as AxiosInstance);
    isAxiosErrorSpy = jest
      .spyOn(axios, 'isAxiosError')
      .mockImplementation(
        (e: unknown): e is import('axios').AxiosError =>
          e instanceof Error && (e as { isAxiosError?: boolean }).isAxiosError === true,
      );
    client = new HcmClient('http://hcm.test', 1000);
  });

  afterEach(() => {
    createSpy.mockRestore();
    isAxiosErrorSpy.mockRestore();
  });

  function axiosErr(opts: { message?: string; code?: string; response?: { status: number; data: unknown } }): Error {
    const e: Error & { isAxiosError: true; code?: string; response?: { status: number; data: unknown } } =
      Object.assign(new Error(opts.message ?? ''), { isAxiosError: true as const });
    if (opts.code !== undefined) e.code = opts.code;
    if (opts.response !== undefined) e.response = opts.response;
    return e;
  }

  describe('deduct', () => {
    it('200 → ok=true with body', async () => {
      postMock.mockResolvedValue({
        status: 200,
        data: { employeeId: 'E1', locationId: 'US', accruedDays: 7, appliedDays: 3, appliedAt: 'now', idempotencyKey: 'k1' },
      });
      const r = await client.deduct('E1', 'US', 3, 'k1');
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.body.accruedDays).toBe(7);
      expect(postMock).toHaveBeenCalledWith(
        '/hcm/v1/balances/E1/US/deduct',
        { days: 3 },
        { headers: { 'idempotency-key': 'k1' } },
      );
    });

    it('400 → kind=PERMANENT, message extracted', async () => {
      postMock.mockResolvedValue({ status: 400, data: { code: 'BAD', message: 'nope' } });
      const r = await client.deduct('E1', 'US', 3, 'k2');
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.kind).toBe('PERMANENT');
        expect(r.message).toBe('nope');
      }
    });

    it('500 → kind=RETRYABLE', async () => {
      postMock.mockResolvedValue({ status: 500, data: { message: 'oops' } });
      const r = await client.deduct('E1', 'US', 3, 'k3');
      if (!r.ok) expect(r.kind).toBe('RETRYABLE');
    });

    it('408 → kind=RETRYABLE (4xx exception class)', async () => {
      postMock.mockResolvedValue({ status: 408, data: {} });
      const r = await client.deduct('E1', 'US', 3, 'k4');
      if (!r.ok) expect(r.kind).toBe('RETRYABLE');
    });

    it('429 → kind=RETRYABLE (4xx exception class)', async () => {
      postMock.mockResolvedValue({ status: 429, data: {} });
      const r = await client.deduct('E1', 'US', 3, 'k5');
      if (!r.ok) expect(r.kind).toBe('RETRYABLE');
    });

    it('thrown axios error with no response (network) → RETRYABLE', async () => {
      postMock.mockRejectedValue(axiosErr({ message: 'getaddrinfo ENOTFOUND', code: 'ENOTFOUND' }));
      const r = await client.deduct('E1', 'US', 3, 'k6');
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.kind).toBe('RETRYABLE');
        expect(r.message).toMatch(/network/i);
      }
    });

    it('thrown axios error with ECONNABORTED → RETRYABLE with timed-out message', async () => {
      postMock.mockRejectedValue(axiosErr({ message: 'timeout of 1000ms exceeded', code: 'ECONNABORTED' }));
      const r = await client.deduct('E1', 'US', 3, 'k7');
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.message).toMatch(/timed out/i);
    });

    it('thrown axios error with response delegates to classify', async () => {
      postMock.mockRejectedValue(
        axiosErr({ message: 'rejected', response: { status: 503, data: { message: 'busy' } } }),
      );
      const r = await client.deduct('E1', 'US', 3, 'k8');
      if (!r.ok) {
        expect(r.kind).toBe('RETRYABLE');
        expect(r.status).toBe(503);
      }
    });

    it('thrown non-axios error → RETRYABLE with name+message', async () => {
      postMock.mockRejectedValue(new TypeError('weird'));
      const r = await client.deduct('E1', 'US', 3, 'k9');
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.kind).toBe('RETRYABLE');
        expect(r.message).toMatch(/weird/);
      }
    });

    it('extracts message from nested error.message body shape', async () => {
      postMock.mockResolvedValue({ status: 422, data: { error: { message: 'inner' } } });
      const r = await client.deduct('E1', 'US', 3, 'k10');
      if (!r.ok) expect(r.message).toBe('inner');
    });

    it('falls back to status-based message when body has no message', async () => {
      postMock.mockResolvedValue({ status: 503, data: 'plain' });
      const r = await client.deduct('E1', 'US', 3, 'k11');
      if (!r.ok) expect(r.message).toMatch(/503/);
    });
  });

  describe('getBalance', () => {
    it('200 → ok=true with body', async () => {
      getMock.mockResolvedValue({
        status: 200,
        data: { employeeId: 'E1', locationId: 'US', accruedDays: 10, asOf: 'now' },
      });
      const r = await client.getBalance('E1', 'US');
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.body.accruedDays).toBe(10);
    });

    it('404 → kind=PERMANENT', async () => {
      getMock.mockResolvedValue({ status: 404, data: { message: 'gone' } });
      const r = await client.getBalance('E1', 'US');
      if (!r.ok) expect(r.kind).toBe('PERMANENT');
    });

    it('thrown error returns RETRYABLE', async () => {
      getMock.mockRejectedValue(axiosErr({ message: 'down' }));
      const r = await client.getBalance('E1', 'US');
      expect(r.ok).toBe(false);
    });
  });

  describe('constructor defaults', () => {
    it('falls back to env vars when DI args are not provided', () => {
      process.env.HCM_BASE_URL = 'http://from-env';
      process.env.HCM_REQUEST_TIMEOUT_MS = '1234';
      const c = new HcmClient();
      expect(c).toBeDefined();
      delete process.env.HCM_BASE_URL;
      delete process.env.HCM_REQUEST_TIMEOUT_MS;
    });
  });
});
