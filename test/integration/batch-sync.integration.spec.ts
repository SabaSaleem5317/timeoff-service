import 'reflect-metadata';
import request from 'supertest';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { startBothApps, stopBothApps, type IntegrationApps } from './helpers';
import { DriftSeverity, DriftStatus, OutboxStatus, RequestStatus } from '@contracts';
import { OutboxEntity } from '../../apps/timeoff-service/src/persistence/entities/outbox.entity';
import { TimeOffRequestEntity } from '../../apps/timeoff-service/src/persistence/entities/time-off-request.entity';
import { BalanceEntity } from '../../apps/timeoff-service/src/persistence/entities/balance.entity';
import { DriftEventEntity } from '../../apps/timeoff-service/src/persistence/entities/drift-event.entity';
import { OutboxWorker } from '../../apps/timeoff-service/src/hcm-sync/outbox.worker';
import { SeedService } from '../../apps/timeoff-service/src/employees/seed.service';

describe('Batch sync — S7 (verify outbox) and S8 (silent-200 detection)', () => {
  let apps: IntegrationApps;
  let worker: OutboxWorker;
  let outboxRepo: Repository<OutboxEntity>;
  let requestRepo: Repository<TimeOffRequestEntity>;
  let balanceRepo: Repository<BalanceEntity>;
  let driftRepo: Repository<DriftEventEntity>;

  beforeAll(async () => {
    process.env.SKIP_SEED = 'true';
    apps = await startBothApps({ outboxMaxAttempts: 3, hcmTimeoutMs: 5000 });
    worker = apps.timeoff.get(OutboxWorker);
    outboxRepo = apps.timeoff.get<Repository<OutboxEntity>>(getRepositoryToken(OutboxEntity));
    requestRepo = apps.timeoff.get<Repository<TimeOffRequestEntity>>(
      getRepositoryToken(TimeOffRequestEntity),
    );
    balanceRepo = apps.timeoff.get<Repository<BalanceEntity>>(getRepositoryToken(BalanceEntity));
    driftRepo = apps.timeoff.get<Repository<DriftEventEntity>>(getRepositoryToken(DriftEventEntity));

    await apps.timeoff.get(SeedService).run();
  });

  afterAll(async () => {
    await stopBothApps(apps);
    delete process.env.SKIP_SEED;
  });

  beforeEach(async () => {
    await request(apps.hcmBaseUrl).post('/_mock/reset').expect(200);
    await driftRepo.clear();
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

  async function submitApproveTick(days: number, opts: { silentSuccess?: boolean } = {}): Promise<string> {
    return submitApproveTickN(days, '2030-09-01', opts);
  }

  /** Date-parameterised variant for tests that need multiple non-overlapping
   *  requests in the same case (multi-pending-verify scenarios). */
  async function submitApproveTickN(
    days: number,
    startDate: string,
    opts: { silentSuccess?: boolean } = {},
  ): Promise<string> {
    const end = new Date(new Date(startDate).getTime() + (days - 1) * 86_400_000)
      .toISOString()
      .slice(0, 10);
    const submit = await request(apps.timeoffBaseUrl)
      .post('/api/employees/E001/time-off')
      .send({ locationId: 'US', startDate, endDate: end })
      .expect(201);
    const id = submit.body.id as string;
    await request(apps.timeoffBaseUrl)
      .post(`/api/time-off/${id}/approve`)
      .send({ managerId: 'M001' })
      .expect(200);
    if (opts.silentSuccess) {
      await request(apps.hcmBaseUrl).post('/_mock/fault/silent-success').send({ count: 1 }).expect(200);
    }
    await worker.tick();
    return id;
  }

  describe('S7 — outbox VERIFIED by next batch when HCM matches expectation', () => {
    it('after worker tick (real success), batch with matching accrued marks outbox VERIFIED', async () => {
      const id = await submitApproveTick(5);

      // Local balance: 15 (after deduct). HCM: 15 (real deduct applied).
      // Worker has set outbox to SUCCEEDED_PENDING_VERIFY.
      const obBefore = await outboxRepo.findOneByOrFail({ requestId: id });
      expect(obBefore.status).toBe(OutboxStatus.SUCCEEDED_PENDING_VERIFY);

      const batchRes = await request(apps.timeoffBaseUrl)
        .post('/api/hcm/batch')
        .send({
          correlationId: 's7-verify',
          generatedAt: '2026-04-25T00:00:00Z',
          balances: [{ employeeId: 'E001', locationId: 'US', accruedDays: 15 }],
        })
        .expect(200);
      expect(batchRes.body.driftsDetected).toBe(0);

      const obAfter = await outboxRepo.findOneByOrFail({ requestId: id });
      expect(obAfter.status).toBe(OutboxStatus.VERIFIED);
      expect(await driftRepo.count()).toBe(0);
    });
  });

  describe('S8 — silent-200 detected by batch, outbox re-queued, request DRIFT_SUSPENDED', () => {
    it('the headline defensive case end-to-end', async () => {
      const id = await submitApproveTick(5, { silentSuccess: true });

      // Local: accrued=15, reserved=0 (we trusted HCM's 200). Outbox PENDING_VERIFY.
      // HCM: accrued=20 (silent failure — never applied).
      const obBefore = await outboxRepo.findOneByOrFail({ requestId: id });
      expect(obBefore.status).toBe(OutboxStatus.SUCCEEDED_PENDING_VERIFY);

      const balBefore = await balanceRepo.findOneByOrFail({ employeeExternalId: 'E001', locationId: 'US' });
      expect(balBefore.accruedDays).toBe(15);
      expect(balBefore.reservedDays).toBe(0);

      const reqBefore = await requestRepo.findOneByOrFail({ id });
      expect(reqBefore.status).toBe(RequestStatus.CONFIRMED);

      // Batch arrives showing HCM's true state (still 20).
      const batchRes = await request(apps.timeoffBaseUrl)
        .post('/api/hcm/batch')
        .send({
          correlationId: 's8-silent',
          generatedAt: '2026-04-25T00:00:00Z',
          balances: [{ employeeId: 'E001', locationId: 'US', accruedDays: 20 }],
        })
        .expect(200);
      expect(batchRes.body.driftsDetected).toBeGreaterThanOrEqual(1);

      // Effects:
      //  - drift event raised, severity CRITICAL, source OUTBOX_VERIFY
      //  - request → DRIFT_SUSPENDED
      //  - outbox row reset to PENDING (same idempotency key)
      //  - balance restored: accrued=20 (HCM truth), reserved restored to 5
      const drifts = await driftRepo.find();
      expect(drifts).toHaveLength(1);
      expect(drifts[0]!.severity).toBe(DriftSeverity.CRITICAL);
      expect(drifts[0]!.relatedOutboxId).toBe(obBefore.id);
      expect(drifts[0]!.status).toBe(DriftStatus.OPEN);

      const reqAfter = await requestRepo.findOneByOrFail({ id });
      expect(reqAfter.status).toBe(RequestStatus.DRIFT_SUSPENDED);

      const obAfter = await outboxRepo.findOneByOrFail({ requestId: id });
      expect(obAfter.status).toBe(OutboxStatus.PENDING);
      expect(obAfter.attempts).toBe(0);
      expect(obAfter.idempotencyKey).toBe(obBefore.idempotencyKey); // SAME key for HCM dedupe

      const balAfter = await balanceRepo.findOneByOrFail({ employeeExternalId: 'E001', locationId: 'US' });
      expect(balAfter.accruedDays).toBe(20);
      expect(balAfter.reservedDays).toBe(5);
    });

    it('after silent-200 detected, worker retry succeeds and request returns to CONFIRMED-class state', async () => {
      const id = await submitApproveTick(5, { silentSuccess: true });

      await request(apps.timeoffBaseUrl)
        .post('/api/hcm/batch')
        .send({
          correlationId: 's8-then-retry',
          generatedAt: '2026-04-25T00:00:00Z',
          balances: [{ employeeId: 'E001', locationId: 'US', accruedDays: 20 }],
        })
        .expect(200);

      // Simulate the HCM-side fix: clear the cached idempotency so the same
      // key takes the real deduct path. (In a real system, either HCM has
      // self-healed by retry time, or we route through a different deduct
      // window. The mock makes this explicit for tests.)
      await request(apps.hcmBaseUrl).post(`/_mock/idempotency/${id}/forget`).expect(200);

      // Now retry — no fault configured this time, deduct will actually apply.
      await worker.tick();

      const ob = await outboxRepo.findOneByOrFail({ requestId: id });
      expect(ob.status).toBe(OutboxStatus.SUCCEEDED_PENDING_VERIFY);

      // Local: accrued=15 again (real deduct). HCM: accrued=15 (actually applied).
      const bal = await balanceRepo.findOneByOrFail({ employeeExternalId: 'E001', locationId: 'US' });
      expect(bal.accruedDays).toBe(15);
      expect(bal.reservedDays).toBe(0);

      const hcmCheck = await request(apps.hcmBaseUrl).get('/hcm/v1/balances/E001/US').expect(200);
      expect(hcmCheck.body.accruedDays).toBe(15);

      const req = await requestRepo.findOneByOrFail({ id });
      expect(req.status).toBe(RequestStatus.CONFIRMED);
    });
  });

  describe('Multi-pending-verify reconciliation (architect MAJOR fix)', () => {
    it('two PENDING_VERIFY rows where HCM applied BOTH → both VERIFIED', async () => {
      // Two requests submitted, both approved, worker drains both → 20 - 3 - 2 = 15 on HCM.
      const id1 = await submitApproveTickN(3, '2030-09-01');
      const id2 = await submitApproveTickN(2, '2030-09-10');

      // Sanity: both should be PENDING_VERIFY locally and HCM at 15.
      const ob1 = await outboxRepo.findOneByOrFail({ requestId: id1 });
      const ob2 = await outboxRepo.findOneByOrFail({ requestId: id2 });
      expect(ob1.status).toBe(OutboxStatus.SUCCEEDED_PENDING_VERIFY);
      expect(ob2.status).toBe(OutboxStatus.SUCCEEDED_PENDING_VERIFY);
      expect(
        (await request(apps.hcmBaseUrl).get('/hcm/v1/balances/E001/US')).body.accruedDays,
      ).toBe(15);

      // Batch reports HCM=15 — matches "all applied" expectation.
      await request(apps.timeoffBaseUrl)
        .post('/api/hcm/batch')
        .send({
          correlationId: 'multi-verified',
          generatedAt: '2026-04-25T00:00:00Z',
          balances: [{ employeeId: 'E001', locationId: 'US', accruedDays: 15 }],
        })
        .expect(200);

      const ob1After = await outboxRepo.findOneByOrFail({ requestId: id1 });
      const ob2After = await outboxRepo.findOneByOrFail({ requestId: id2 });
      expect(ob1After.status).toBe(OutboxStatus.VERIFIED);
      expect(ob2After.status).toBe(OutboxStatus.VERIFIED);
      expect(await driftRepo.count()).toBe(0);
    });

    it('two PENDING_VERIFY rows where HCM applied NONE → both re-queued, single CRITICAL drift', async () => {
      // Submit + approve two requests. Inject silent-success TWICE so both
      // worker calls return 200 without applying.
      const id1 = await submitApproveTickN(3, '2030-09-01', { silentSuccess: true });
      const id2 = await submitApproveTickN(2, '2030-09-10', { silentSuccess: true });

      // Local says both CONFIRMED + accrued debited; HCM still shows 20.
      expect(
        (await request(apps.hcmBaseUrl).get('/hcm/v1/balances/E001/US')).body.accruedDays,
      ).toBe(20);
      const balLocal = await balanceRepo.findOneByOrFail({ employeeExternalId: 'E001', locationId: 'US' });
      expect(balLocal.accruedDays).toBe(15); // 20 - 3 - 2 = 15

      // Batch reports HCM=20 — matches "none applied" (priorAccrued=15 + pendingSum=5 = 20).
      await request(apps.timeoffBaseUrl)
        .post('/api/hcm/batch')
        .send({
          correlationId: 'multi-silent',
          generatedAt: '2026-04-25T00:00:00Z',
          balances: [{ employeeId: 'E001', locationId: 'US', accruedDays: 20 }],
        })
        .expect(200);

      // Both outboxes back to PENDING with same idempotency keys.
      const ob1 = await outboxRepo.findOneByOrFail({ requestId: id1 });
      const ob2 = await outboxRepo.findOneByOrFail({ requestId: id2 });
      expect(ob1.status).toBe(OutboxStatus.PENDING);
      expect(ob2.status).toBe(OutboxStatus.PENDING);
      expect(ob1.idempotencyKey).toBe(id1);
      expect(ob2.idempotencyKey).toBe(id2);

      // Both requests suspended.
      const r1 = await requestRepo.findOneByOrFail({ id: id1 });
      const r2 = await requestRepo.findOneByOrFail({ id: id2 });
      expect(r1.status).toBe(RequestStatus.DRIFT_SUSPENDED);
      expect(r2.status).toBe(RequestStatus.DRIFT_SUSPENDED);

      // Reservations restored: 0 (post-commit) → 5 (3 + 2).
      const balAfter = await balanceRepo.findOneByOrFail({ employeeExternalId: 'E001', locationId: 'US' });
      expect(balAfter.accruedDays).toBe(20);
      expect(balAfter.reservedDays).toBe(5);
      expect(balAfter.frozen).toBe(0); // 20 >= 5, invariant holds

      // Single CRITICAL drift event covers the whole set.
      const drifts = await driftRepo.find();
      expect(drifts).toHaveLength(1);
      expect(drifts[0]!.severity).toBe(DriftSeverity.CRITICAL);
      expect(drifts[0]!.notes).toMatch(/2 outbox row\(s\)/);
    });

    it('PARTIAL application (one applied, one not) → WARN drift, both outboxes left in PENDING_VERIFY for manual review', async () => {
      // First call: real success (HCM applied 3). Second call: silent-success.
      const id1 = await submitApproveTickN(3, '2030-09-01');
      // Now inject silent-success for the second.
      await request(apps.hcmBaseUrl).post('/_mock/fault/silent-success').send({ count: 1 }).expect(200);
      const id2 = await submitApproveTickN(2, '2030-09-10');

      // Local says both CONFIRMED, accrued = 20 - 3 - 2 = 15.
      // HCM says accrued = 17 (3 applied, 2 silently swallowed).
      expect(
        (await request(apps.hcmBaseUrl).get('/hcm/v1/balances/E001/US')).body.accruedDays,
      ).toBe(17);

      // Batch reports HCM=17. Local priorAccrued=15. pendingSum=5.
      // Neither matches "all applied" (15) nor "none applied" (20) → WARN drift.
      await request(apps.timeoffBaseUrl)
        .post('/api/hcm/batch')
        .send({
          correlationId: 'multi-partial',
          generatedAt: '2026-04-25T00:00:00Z',
          balances: [{ employeeId: 'E001', locationId: 'US', accruedDays: 17 }],
        })
        .expect(200);

      const drifts = await driftRepo.find();
      expect(drifts).toHaveLength(1);
      expect(drifts[0]!.severity).toBe(DriftSeverity.WARN);
      expect(drifts[0]!.notes).toMatch(/Reconciliation indeterminate/);

      // Outboxes left in PENDING_VERIFY for manual review (no auto-VERIFY).
      const ob1 = await outboxRepo.findOneByOrFail({ requestId: id1 });
      const ob2 = await outboxRepo.findOneByOrFail({ requestId: id2 });
      expect(ob1.status).toBe(OutboxStatus.SUCCEEDED_PENDING_VERIFY);
      expect(ob2.status).toBe(OutboxStatus.SUCCEEDED_PENDING_VERIFY);
    });
  });

  describe('Anniversary bonus mid-flight (no outbox in flight)', () => {
    it('batch with HCM-side increase produces INFO drift; reservations preserved', async () => {
      // Scenario: employee has a pending submission but HCM grants anniversary days.
      const submit = await request(apps.timeoffBaseUrl)
        .post('/api/employees/E001/time-off')
        .send({ locationId: 'US', startDate: '2030-09-01', endDate: '2030-09-03' })
        .expect(201);
      const id = submit.body.id as string;
      // Deliberately do NOT approve — we want to test pure HCM-side change.

      const balBefore = await balanceRepo.findOneByOrFail({ employeeExternalId: 'E001', locationId: 'US' });
      expect(balBefore.accruedDays).toBe(20);
      expect(balBefore.reservedDays).toBe(3);

      // HCM grants 5 anniversary days, then batches.
      await request(apps.hcmBaseUrl)
        .post('/_mock/anniversary/E001')
        .send({ bonusDays: 5, locationId: 'US' })
        .expect(200);

      await request(apps.timeoffBaseUrl)
        .post('/api/hcm/batch')
        .send({
          correlationId: 'anniv-1',
          generatedAt: '2026-04-25T00:00:00Z',
          balances: [{ employeeId: 'E001', locationId: 'US', accruedDays: 25 }],
        })
        .expect(200);

      const balAfter = await balanceRepo.findOneByOrFail({ employeeExternalId: 'E001', locationId: 'US' });
      expect(balAfter.accruedDays).toBe(25);
      expect(balAfter.reservedDays).toBe(3); // reservation preserved
      expect(balAfter.frozen).toBe(0);

      const drifts = await driftRepo.find();
      expect(drifts).toHaveLength(1);
      expect(drifts[0]!.severity).toBe(DriftSeverity.INFO);

      // Pending request still exists.
      const req = await requestRepo.findOneByOrFail({ id });
      expect(req.status).toBe(RequestStatus.PENDING_APPROVAL);
    });
  });
});
