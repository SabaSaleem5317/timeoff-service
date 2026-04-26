import 'reflect-metadata';
import request from 'supertest';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { startBothApps, stopBothApps, type IntegrationApps } from './helpers';
import { OutboxStatus, RequestStatus } from '@contracts';
import { OutboxEntity } from '../../apps/timeoff-service/src/persistence/entities/outbox.entity';
import { TimeOffRequestEntity } from '../../apps/timeoff-service/src/persistence/entities/time-off-request.entity';
import { BalanceEntity } from '../../apps/timeoff-service/src/persistence/entities/balance.entity';
import { OutboxWorker } from '../../apps/timeoff-service/src/hcm-sync/outbox.worker';
import { SeedService } from '../../apps/timeoff-service/src/employees/seed.service';

describe('Outbox worker — H1..H8 integration tests against real HCM mock', () => {
  let apps: IntegrationApps;
  let worker: OutboxWorker;
  let outboxRepo: Repository<OutboxEntity>;
  let requestRepo: Repository<TimeOffRequestEntity>;
  let balanceRepo: Repository<BalanceEntity>;

  beforeAll(async () => {
    process.env.SKIP_SEED = 'true';
    apps = await startBothApps({ outboxMaxAttempts: 3, hcmTimeoutMs: 5000 });
    worker = apps.timeoff.get(OutboxWorker);
    outboxRepo = apps.timeoff.get<Repository<OutboxEntity>>(getRepositoryToken(OutboxEntity));
    requestRepo = apps.timeoff.get<Repository<TimeOffRequestEntity>>(
      getRepositoryToken(TimeOffRequestEntity),
    );
    balanceRepo = apps.timeoff.get<Repository<BalanceEntity>>(getRepositoryToken(BalanceEntity));

    // Seed employees + balances ONCE.
    await apps.timeoff.get(SeedService).run();
  });

  afterAll(async () => {
    await stopBothApps(apps);
    delete process.env.SKIP_SEED;
  });

  beforeEach(async () => {
    // Reset HCM mock + ephemeral state, but keep employees + balance rows.
    await request(apps.hcmBaseUrl).post('/_mock/reset').expect(200);
    await outboxRepo.clear();
    await requestRepo.clear();
    await balanceRepo.update(
      { employeeExternalId: 'E001', locationId: 'US' },
      { accruedDays: 20, reservedDays: 0, frozen: 0, frozenReason: null },
    );
    await request(apps.hcmBaseUrl)
      .post('/_mock/balances/E001/US')
      .send({ accruedDays: 20 })
      .expect(200);
  });

  async function submitAndApprove(days = 5): Promise<string> {
    const start = '2030-09-01';
    const end = new Date(new Date(start).getTime() + (days - 1) * 86_400_000)
      .toISOString()
      .slice(0, 10);
    const submit = await request(apps.timeoffBaseUrl)
      .post('/api/employees/E001/time-off')
      .send({ locationId: 'US', startDate: start, endDate: end })
      .expect(201);
    const id = submit.body.id as string;
    await request(apps.timeoffBaseUrl)
      .post(`/api/time-off/${id}/approve`)
      .send({ managerId: 'M001' })
      .expect(200);
    return id;
  }

  describe('H1 — happy path', () => {
    it('approve → worker tick → request CONFIRMED, outbox SUCCEEDED_PENDING_VERIFY, balance debited locally and on HCM', async () => {
      const id = await submitAndApprove(5);

      const result = await worker.tick();
      expect(result.processed).toBe(1);
      expect(result.succeeded).toBe(1);

      const req = await requestRepo.findOneByOrFail({ id });
      expect(req.status).toBe(RequestStatus.CONFIRMED);

      const ob = await outboxRepo.findOneByOrFail({ requestId: id });
      expect(ob.status).toBe(OutboxStatus.SUCCEEDED_PENDING_VERIFY);
      expect(ob.attempts).toBe(1);

      const bal = await balanceRepo.findOneByOrFail({ employeeExternalId: 'E001', locationId: 'US' });
      expect(bal.accruedDays).toBe(15);
      expect(bal.reservedDays).toBe(0);

      const hcm = await request(apps.hcmBaseUrl).get('/hcm/v1/balances/E001/US').expect(200);
      expect(hcm.body.accruedDays).toBe(15);
    });
  });

  describe('H2 — transient 5xx', () => {
    it('returns FAILED_RETRYABLE with backoff in the future', async () => {
      const id = await submitAndApprove(2);
      await request(apps.hcmBaseUrl)
        .post('/_mock/fault/http-error')
        .send({ count: 1, status: 503 })
        .expect(200);

      const result = await worker.tick();
      expect(result.retried).toBe(1);

      const ob = await outboxRepo.findOneByOrFail({ requestId: id });
      expect(ob.status).toBe(OutboxStatus.FAILED_RETRYABLE);
      expect(ob.attempts).toBe(1);
      expect(ob.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
    });
  });

  describe('H3 — transient then success', () => {
    it('after backoff window, second tick succeeds', async () => {
      const id = await submitAndApprove(2);
      await request(apps.hcmBaseUrl)
        .post('/_mock/fault/http-error')
        .send({ count: 1, status: 500 })
        .expect(200);

      await worker.tick(); // first attempt — fails retryable
      // Force backoff to elapse for deterministic test.
      await outboxRepo.update({ requestId: id }, { nextAttemptAt: new Date(Date.now() - 1000) });

      await worker.tick(); // second attempt — succeeds (mock fault counter spent)

      const req = await requestRepo.findOneByOrFail({ id });
      expect(req.status).toBe(RequestStatus.CONFIRMED);
      const ob = await outboxRepo.findOneByOrFail({ requestId: id });
      expect(ob.attempts).toBe(2);
    });
  });

  describe('H4 — permanent 4xx', () => {
    it('marks request FAILED, outbox FAILED_PERMANENT, releases reservation', async () => {
      const id = await submitAndApprove(2);
      // Use 422 (unprocessable) — clearly permanent in our taxonomy.
      await request(apps.hcmBaseUrl)
        .post('/_mock/fault/http-error')
        .send({ count: 1, status: 422 })
        .expect(200);

      const result = await worker.tick();
      expect(result.permanent).toBe(1);

      const req = await requestRepo.findOneByOrFail({ id });
      expect(req.status).toBe(RequestStatus.FAILED);
      expect(req.decisionReason).toContain('HCM rejected');

      const ob = await outboxRepo.findOneByOrFail({ requestId: id });
      expect(ob.status).toBe(OutboxStatus.FAILED_PERMANENT);

      const bal = await balanceRepo.findOneByOrFail({ employeeExternalId: 'E001', locationId: 'US' });
      expect(bal.reservedDays).toBe(0); // released
      expect(bal.accruedDays).toBe(20); // never debited
    });
  });

  describe('H5 — timeout', () => {
    it('treats slow > timeout as RETRYABLE', async () => {
      const id = await submitAndApprove(2);
      // Slow > the 5000ms timeout configured in beforeAll.
      await request(apps.hcmBaseUrl).post('/_mock/fault/slow').send({ count: 1, delayMs: 7000 }).expect(200);

      const result = await worker.tick();
      expect(result.retried).toBe(1);

      const ob = await outboxRepo.findOneByOrFail({ requestId: id });
      expect(ob.status).toBe(OutboxStatus.FAILED_RETRYABLE);
      expect(ob.lastError).toMatch(/timed out|timeout/i);
    }, 20_000);
  });

  describe('H6 — exhausting retries', () => {
    it('after maxAttempts retryables, degrades to FAILED_PERMANENT and releases', async () => {
      const id = await submitAndApprove(2);
      // We configured maxAttempts=3. Schedule 3 retryable failures.
      await request(apps.hcmBaseUrl)
        .post('/_mock/fault/http-error')
        .send({ count: 3, status: 503 })
        .expect(200);

      // First attempt — retryable
      await worker.tick();
      let ob = await outboxRepo.findOneByOrFail({ requestId: id });
      expect(ob.attempts).toBe(1);
      expect(ob.status).toBe(OutboxStatus.FAILED_RETRYABLE);

      // Force backoff to elapse for second attempt
      await outboxRepo.update({ requestId: id }, { nextAttemptAt: new Date(Date.now() - 1000) });
      await worker.tick();
      ob = await outboxRepo.findOneByOrFail({ requestId: id });
      expect(ob.attempts).toBe(2);

      // Third attempt → exhausted (3 == maxAttempts)
      await outboxRepo.update({ requestId: id }, { nextAttemptAt: new Date(Date.now() - 1000) });
      await worker.tick();
      ob = await outboxRepo.findOneByOrFail({ requestId: id });
      expect(ob.attempts).toBe(3);
      expect(ob.status).toBe(OutboxStatus.FAILED_PERMANENT);

      const req = await requestRepo.findOneByOrFail({ id });
      expect(req.status).toBe(RequestStatus.FAILED);
      const bal = await balanceRepo.findOneByOrFail({ employeeExternalId: 'E001', locationId: 'US' });
      expect(bal.reservedDays).toBe(0);
      expect(bal.accruedDays).toBe(20);
    });
  });

  describe('H7 — silent success (the headline case)', () => {
    it('outbox sits at SUCCEEDED_PENDING_VERIFY; HCM did NOT actually apply the deduct', async () => {
      const id = await submitAndApprove(5);
      await request(apps.hcmBaseUrl).post('/_mock/fault/silent-success').send({ count: 1 }).expect(200);

      const result = await worker.tick();
      expect(result.succeeded).toBe(1);

      const ob = await outboxRepo.findOneByOrFail({ requestId: id });
      expect(ob.status).toBe(OutboxStatus.SUCCEEDED_PENDING_VERIFY);

      const req = await requestRepo.findOneByOrFail({ id });
      expect(req.status).toBe(RequestStatus.CONFIRMED);

      // Local balance was decremented (we trusted HCM's 200) — but HCM
      // actually shows the original amount. This drift is what Stage 7's
      // batch sync will catch.
      const bal = await balanceRepo.findOneByOrFail({ employeeExternalId: 'E001', locationId: 'US' });
      expect(bal.accruedDays).toBe(15);

      const hcm = await request(apps.hcmBaseUrl).get('/hcm/v1/balances/E001/US').expect(200);
      expect(hcm.body.accruedDays).toBe(20); // <-- HCM is unchanged!
    });
  });

  describe('H8 — idempotency end-to-end', () => {
    it('a retry uses the same Idempotency-Key; HCM dedupes; only one debit lands', async () => {
      const id = await submitAndApprove(3);
      // Mock returns 503 once → retry → succeeds. Both calls carry the SAME
      // Idempotency-Key (the request id). The mock's internal idempotency
      // store ensures only one mutation is applied.
      await request(apps.hcmBaseUrl)
        .post('/_mock/fault/http-error')
        .send({ count: 1, status: 503 })
        .expect(200);

      await worker.tick(); // retryable
      await outboxRepo.update({ requestId: id }, { nextAttemptAt: new Date(Date.now() - 1000) });
      await worker.tick(); // succeeds

      const ob = await outboxRepo.findOneByOrFail({ requestId: id });
      expect(ob.status).toBe(OutboxStatus.SUCCEEDED_PENDING_VERIFY);

      const hcm = await request(apps.hcmBaseUrl).get('/hcm/v1/balances/E001/US').expect(200);
      expect(hcm.body.accruedDays).toBe(17); // 20 - 3, applied exactly once
    });
  });
});
