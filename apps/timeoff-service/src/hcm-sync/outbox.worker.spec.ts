import { INestApplication } from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { createTestApp } from '../../test-utils/create-test-app';
import { BalanceEntity } from '../persistence/entities/balance.entity';
import { OutboxEntity } from '../persistence/entities/outbox.entity';
import { TimeOffRequestEntity } from '../persistence/entities/time-off-request.entity';
import { DriftEventEntity } from '../persistence/entities/drift-event.entity';
import { EmployeesModule } from '../employees/employees.module';
import { BalancesModule } from '../balances/balances.module';
import { HcmSyncModule } from './hcm-sync.module';
import { OutboxWorker } from './outbox.worker';
import { HcmClient } from './hcm.client';
import { OutboxService } from './outbox.service';
import { OutboxOperationType, OutboxStatus, RequestStatus, SyncSource } from '@contracts';
import { v4 as uuid } from 'uuid';

/**
 * Worker tests with HcmClient mocked at the method level — exercises every
 * branch of `processOne` deterministically without HTTP.
 */
describe('OutboxWorker — branch coverage with mocked HcmClient', () => {
  let app: INestApplication;
  let worker: OutboxWorker;
  let outbox: OutboxService;
  let outboxRepo: Repository<OutboxEntity>;
  let requestRepo: Repository<TimeOffRequestEntity>;
  let balanceRepo: Repository<BalanceEntity>;
  let mockDeduct: jest.Mock;

  beforeEach(async () => {
    process.env.SKIP_SEED = 'true';
    process.env.OUTBOX_WORKER_AUTO = 'false';
    process.env.OUTBOX_MAX_ATTEMPTS = '3';
    mockDeduct = jest.fn();
    app = await createTestApp({
      imports: [EmployeesModule, BalancesModule, HcmSyncModule],
      customise: (b) =>
        b.overrideProvider(HcmClient).useValue({
          deduct: mockDeduct,
          getBalance: jest.fn(),
        }),
    });
    worker = app.get(OutboxWorker);
    outbox = app.get(OutboxService);
    outboxRepo = app.get<Repository<OutboxEntity>>(getRepositoryToken(OutboxEntity));
    requestRepo = app.get<Repository<TimeOffRequestEntity>>(getRepositoryToken(TimeOffRequestEntity));
    balanceRepo = app.get<Repository<BalanceEntity>>(getRepositoryToken(BalanceEntity));
  });

  afterEach(async () => {
    await app.close();
    delete process.env.SKIP_SEED;
    delete process.env.OUTBOX_WORKER_AUTO;
    delete process.env.OUTBOX_MAX_ATTEMPTS;
  });

  async function setup(opts: { accruedDays: number; reservedDays: number; days: number }): Promise<{ requestId: string; outboxId: number }> {
    const requestId = uuid();
    await balanceRepo.save(
      balanceRepo.create({
        employeeExternalId: 'E1',
        locationId: 'US',
        accruedDays: opts.accruedDays,
        reservedDays: opts.reservedDays,
        version: 1,
        frozen: 0,
        frozenReason: null,
        lastHcmSyncAt: new Date(),
        lastHcmSyncSource: SyncSource.INITIAL,
      }),
    );
    await requestRepo.save(
      requestRepo.create({
        id: requestId,
        employeeExternalId: 'E1',
        locationId: 'US',
        startDate: '2030-09-01',
        endDate: '2030-09-03',
        days: opts.days,
        status: RequestStatus.APPROVED,
        idempotencyKey: null,
        managerExternalId: 'M1',
        decisionReason: null,
        decidedAt: new Date(),
        reason: null,
      }),
    );
    const enq = await outbox.enqueue({
      operationType: OutboxOperationType.HCM_DEDUCT,
      requestId,
      employeeId: 'E1',
      locationId: 'US',
      days: opts.days,
    });
    return { requestId, outboxId: enq.id };
  }

  it('SUCCEEDED path — outbox PENDING_VERIFY, request CONFIRMED, balance committed', async () => {
    const { requestId, outboxId } = await setup({ accruedDays: 10, reservedDays: 5, days: 5 });
    mockDeduct.mockResolvedValue({
      ok: true,
      status: 200,
      body: { employeeId: 'E1', locationId: 'US', accruedDays: 5, appliedDays: 5, appliedAt: 'now', idempotencyKey: requestId },
    });

    const r = await worker.tick();
    expect(r.succeeded).toBe(1);

    const ob = await outboxRepo.findOneByOrFail({ id: outboxId });
    expect(ob.status).toBe(OutboxStatus.SUCCEEDED_PENDING_VERIFY);
    const req = await requestRepo.findOneByOrFail({ id: requestId });
    expect(req.status).toBe(RequestStatus.CONFIRMED);
    const bal = await balanceRepo.findOneByOrFail({ employeeExternalId: 'E1', locationId: 'US' });
    expect(bal.accruedDays).toBe(5);
    expect(bal.reservedDays).toBe(0);
  });

  it('PERMANENT 4xx path — request FAILED, reservation released, no balance debit', async () => {
    const { requestId, outboxId } = await setup({ accruedDays: 10, reservedDays: 3, days: 3 });
    mockDeduct.mockResolvedValue({
      ok: false,
      kind: 'PERMANENT',
      status: 400,
      body: { code: 'INVALID' },
      message: 'invalid request',
    });

    const r = await worker.tick();
    expect(r.permanent).toBe(1);

    const ob = await outboxRepo.findOneByOrFail({ id: outboxId });
    expect(ob.status).toBe(OutboxStatus.FAILED_PERMANENT);
    const req = await requestRepo.findOneByOrFail({ id: requestId });
    expect(req.status).toBe(RequestStatus.FAILED);
    expect(req.decisionReason).toContain('HCM rejected');
    const bal = await balanceRepo.findOneByOrFail({ employeeExternalId: 'E1', locationId: 'US' });
    expect(bal.reservedDays).toBe(0);
    expect(bal.accruedDays).toBe(10);
  });

  it('RETRYABLE path under maxAttempts — schedules backoff', async () => {
    const { outboxId } = await setup({ accruedDays: 10, reservedDays: 3, days: 3 });
    mockDeduct.mockResolvedValue({
      ok: false,
      kind: 'RETRYABLE',
      status: 503,
      body: {},
      message: 'busy',
    });

    const r = await worker.tick();
    expect(r.retried).toBe(1);

    const ob = await outboxRepo.findOneByOrFail({ id: outboxId });
    expect(ob.status).toBe(OutboxStatus.FAILED_RETRYABLE);
    expect(ob.attempts).toBe(1);
    expect(ob.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
  });

  it('RETRYABLE at maxAttempts — degrades to PERMANENT and releases', async () => {
    const { requestId, outboxId } = await setup({ accruedDays: 10, reservedDays: 3, days: 3 });
    mockDeduct.mockResolvedValue({
      ok: false,
      kind: 'RETRYABLE',
      status: 500,
      body: {},
      message: 'down',
    });

    // Pre-bump attempts to (max - 1) so the next tick is the final attempt.
    await outboxRepo.update({ id: outboxId }, { attempts: 2 });

    const r = await worker.tick();
    expect(r.permanent).toBe(1);

    const ob = await outboxRepo.findOneByOrFail({ id: outboxId });
    expect(ob.status).toBe(OutboxStatus.FAILED_PERMANENT);
    expect(ob.attempts).toBe(3);
    const req = await requestRepo.findOneByOrFail({ id: requestId });
    expect(req.status).toBe(RequestStatus.FAILED);
    expect(req.decisionReason).toContain('HCM unreachable');
    const bal = await balanceRepo.findOneByOrFail({ employeeExternalId: 'E1', locationId: 'US' });
    expect(bal.reservedDays).toBe(0);
  });

  it('tick processes nothing when no rows are due', async () => {
    const r = await worker.tick();
    expect(r).toEqual({ processed: 0, succeeded: 0, retried: 0, permanent: 0 });
  });

  it('claim losing race: row already moved is skipped', async () => {
    const { outboxId } = await setup({ accruedDays: 10, reservedDays: 3, days: 3 });
    // Manually move the row out of PENDING before tick — simulates double-pickup.
    await outboxRepo.update({ id: outboxId }, { status: OutboxStatus.IN_FLIGHT });
    const r = await worker.tick();
    expect(r.processed).toBe(0);
  });

  it('scheduledTick respects autoInterval=false (no-op)', async () => {
    // With autoInterval=false (set via WORKER_AUTO_INTERVAL provider), the
    // scheduled tick should not call processOne. Verify by setting up work
    // and confirming no fetch happened via the mock.
    await setup({ accruedDays: 10, reservedDays: 3, days: 3 });
    await worker.scheduledTick();
    expect(mockDeduct).not.toHaveBeenCalled();
  });

  /**
   * Senior-dev MAJOR fix: worker commit-failure no longer silently logs.
   * If commitReservation refuses (impossible in normal flow, but possible
   * if state is corrupted), the txn rolls back, a CRITICAL drift is raised,
   * and the outbox is reset to PENDING for retry.
   */
  it('commit-failure after HCM 200 → drift raised + outbox reset (no silent log)', async () => {
    const { requestId, outboxId } = await setup({ accruedDays: 10, reservedDays: 5, days: 5 });

    // Corrupt state so commitReservation refuses: zero out reserved_days
    // BEFORE the worker runs. (HCM call will succeed, then commit will
    // refuse because reserved < days.)
    await balanceRepo.update(
      { employeeExternalId: 'E1', locationId: 'US' },
      { reservedDays: 0 },
    );

    mockDeduct.mockResolvedValue({
      ok: true,
      status: 200,
      body: {
        employeeId: 'E1',
        locationId: 'US',
        accruedDays: 5,
        appliedDays: 5,
        appliedAt: 'now',
        idempotencyKey: requestId,
      },
    });

    const r = await worker.tick();
    expect(r.retried).toBe(1); // reset for retry, not silent succeed

    const ob = await outboxRepo.findOneByOrFail({ id: outboxId });
    expect(ob.status).toBe(OutboxStatus.PENDING);
    expect(ob.lastError).toMatch(/commit failed|Commit failed/i);

    // Verify a drift event was raised
    const driftRepo = app.get<Repository<DriftEventEntity>>(getRepositoryToken(DriftEventEntity));
    const drifts = await driftRepo.find();
    expect(drifts.length).toBeGreaterThanOrEqual(1);
    expect(drifts[0]!.severity).toBe('CRITICAL');
    expect(drifts[0]!.relatedOutboxId).toBe(outboxId);
  });

  /**
   * Backoff scheduling test — proves computeBackoffMs is genuinely on the
   * worker's retry path (QA MAJOR: previous tests mutated nextAttemptAt
   * directly, bypassing the math entirely).
   *
   * Asserts that after a RETRYABLE failure, nextAttemptAt is set roughly
   * `computeBackoffMs(1)` (= 2000ms ± 20% jitter) in the future.
   */
  it('backoff math is on the retry path: nextAttemptAt matches computeBackoffMs(1) within jitter', async () => {
    const { outboxId } = await setup({ accruedDays: 10, reservedDays: 3, days: 3 });
    mockDeduct.mockResolvedValue({ ok: false, kind: 'RETRYABLE', status: 503, body: {}, message: 'busy' });

    const before = Date.now();
    await worker.tick();
    const ob = await outboxRepo.findOneByOrFail({ id: outboxId });
    const delayMs = ob.nextAttemptAt.getTime() - before;
    // computeBackoffMs(1) = 2000 * (0.8..1.2) = 1600..2400 ms.
    expect(delayMs).toBeGreaterThanOrEqual(1500);
    expect(delayMs).toBeLessThanOrEqual(2500);
  });

  /**
   * Second-attempt backoff is roughly 2× first-attempt (with jitter).
   * Drives the row through tick twice, asserts each scheduled delay falls
   * within the expected window for that attempt count.
   */
  it('second retry uses doubled backoff (computeBackoffMs(2) ≈ 4000ms ± 20%)', async () => {
    const { outboxId } = await setup({ accruedDays: 10, reservedDays: 3, days: 3 });
    mockDeduct.mockResolvedValue({ ok: false, kind: 'RETRYABLE', status: 500, body: {}, message: 'down' });

    // First attempt — schedules ~2000ms backoff.
    const t1 = Date.now();
    await worker.tick();
    const after1 = await outboxRepo.findOneByOrFail({ id: outboxId });
    const delay1 = after1.nextAttemptAt.getTime() - t1;
    expect(delay1).toBeGreaterThanOrEqual(1500);
    expect(delay1).toBeLessThanOrEqual(2500);

    // Force ready for second tick (we're testing the BACKOFF MATH, not
    // the wall-clock wait — this still exercises the math via attempts++)
    await outboxRepo.update({ id: outboxId }, { nextAttemptAt: new Date(Date.now() - 1) });

    const t2 = Date.now();
    await worker.tick();
    const after2 = await outboxRepo.findOneByOrFail({ id: outboxId });
    expect(after2.attempts).toBe(2);
    const delay2 = after2.nextAttemptAt.getTime() - t2;
    // computeBackoffMs(2) = 4000 * (0.8..1.2) = 3200..4800 ms.
    expect(delay2).toBeGreaterThanOrEqual(3000);
    expect(delay2).toBeLessThanOrEqual(5000);
  });
});
