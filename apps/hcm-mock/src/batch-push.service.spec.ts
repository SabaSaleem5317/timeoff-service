import { BatchPushService } from './batch-push.service';
import { HcmStateService } from './hcm-state.service';

describe('BatchPushService', () => {
  let state: HcmStateService;
  let svc: BatchPushService;

  beforeEach(() => {
    state = new HcmStateService();
    svc = new BatchPushService(state);
    state.setBalance('E1', 'US', 10);
    state.setBalance('E2', 'UK', 5);
  });

  describe('buildPayload', () => {
    it('serialises all current balances into a HcmBatchPayload', () => {
      const payload = svc.buildPayload('test-corr');
      expect(payload.correlationId).toBe('test-corr');
      expect(payload.balances).toHaveLength(2);
      expect(payload.balances).toEqual(
        expect.arrayContaining([
          { employeeId: 'E1', locationId: 'US', accruedDays: 10 },
          { employeeId: 'E2', locationId: 'UK', accruedDays: 5 },
        ]),
      );
    });

    it('generates a correlationId when none is supplied', () => {
      const payload = svc.buildPayload();
      expect(payload.correlationId).toMatch(/^mock_batch_\d+$/);
    });

    it('produces an empty balances array when state is empty', () => {
      state.reset();
      const payload = svc.buildPayload('empty');
      expect(payload.balances).toEqual([]);
    });
  });

  describe('pushTo', () => {
    let originalFetch: typeof global.fetch;

    beforeEach(() => {
      originalFetch = global.fetch;
    });

    afterEach(() => {
      global.fetch = originalFetch;
    });

    it('POSTs the built payload as JSON to the target URL', async () => {
      const fetchMock = jest.fn().mockResolvedValue({
        status: 200,
        json: async () => ({ syncId: 7 }),
      } as unknown as Response);
      global.fetch = fetchMock as unknown as typeof global.fetch;

      const res = await svc.pushTo('http://target.example/api/hcm/batch', 'corr-1');

      expect(res).toEqual({ status: 200, body: { syncId: 7 } });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe('http://target.example/api/hcm/batch');
      expect(init.method).toBe('POST');
      const body = JSON.parse(init.body as string);
      expect(body.correlationId).toBe('corr-1');
      expect(body.balances).toHaveLength(2);
    });

    it('returns null body when the target response is not JSON', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        status: 200,
        json: async () => {
          throw new Error('not json');
        },
      } as unknown as Response) as unknown as typeof global.fetch;

      const res = await svc.pushTo('http://target.example/api/hcm/batch');
      expect(res.body).toBeNull();
    });
  });
});
