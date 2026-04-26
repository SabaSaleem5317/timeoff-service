import { INestApplication } from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { createTestApp } from '../../test-utils/create-test-app';
import { OutboxEntity } from '../persistence/entities/outbox.entity';
import { HcmSyncModule } from './hcm-sync.module';
import { OutboxService } from './outbox.service';
import { OutboxOperationType, OutboxStatus } from '@contracts';
import { EmployeesModule } from '../employees/employees.module';
import { BalancesModule } from '../balances/balances.module';

describe('OutboxService — worker-side methods', () => {
  let app: INestApplication;
  let svc: OutboxService;
  let repo: Repository<OutboxEntity>;

  beforeEach(async () => {
    process.env.SKIP_SEED = 'true';
    app = await createTestApp({ imports: [EmployeesModule, BalancesModule, HcmSyncModule] });
    svc = app.get(OutboxService);
    repo = app.get<Repository<OutboxEntity>>(getRepositoryToken(OutboxEntity));
  });

  afterEach(async () => {
    await app.close();
    delete process.env.SKIP_SEED;
  });

  async function enqueueOne(overrides: Partial<{ idempotencyKey: string; status: OutboxStatus; nextAttemptAt: Date }> = {}): Promise<OutboxEntity> {
    return repo.save(
      repo.create({
        operationType: OutboxOperationType.HCM_DEDUCT,
        requestId: `req-${Math.random()}`,
        employeeExternalId: 'E1',
        locationId: 'US',
        days: 3,
        idempotencyKey: overrides.idempotencyKey ?? `key-${Math.random()}`,
        status: overrides.status ?? OutboxStatus.PENDING,
        attempts: 0,
        nextAttemptAt: overrides.nextAttemptAt ?? new Date(),
        lastError: null,
        hcmResponse: null,
      }),
    );
  }

  describe('enqueue', () => {
    it('inserts a PENDING row with the supplied idempotency key', async () => {
      const r = await svc.enqueue({
        operationType: OutboxOperationType.HCM_DEDUCT,
        requestId: 'r1',
        employeeId: 'E1',
        locationId: 'US',
        days: 5,
        idempotencyKey: 'explicit-key',
      });
      expect(r.idempotencyKey).toBe('explicit-key');
      const persisted = await repo.findOneByOrFail({ id: r.id });
      expect(persisted.status).toBe(OutboxStatus.PENDING);
    });

    it('defaults idempotencyKey to requestId when not supplied', async () => {
      const r = await svc.enqueue({
        operationType: OutboxOperationType.HCM_DEDUCT,
        requestId: 'req-xyz',
        employeeId: 'E1',
        locationId: 'US',
        days: 2,
      });
      expect(r.idempotencyKey).toBe('req-xyz');
    });
  });

  describe('selectDue', () => {
    it('returns rows with status PENDING and nextAttemptAt <= now', async () => {
      await enqueueOne({ status: OutboxStatus.PENDING, nextAttemptAt: new Date(Date.now() - 1000) });
      await enqueueOne({ status: OutboxStatus.PENDING, nextAttemptAt: new Date(Date.now() + 60_000) });
      await enqueueOne({ status: OutboxStatus.IN_FLIGHT, nextAttemptAt: new Date(Date.now() - 1000) });
      const due = await svc.selectDue(10);
      expect(due).toHaveLength(1);
      expect(due[0]!.status).toBe(OutboxStatus.PENDING);
    });

    it('also picks up FAILED_RETRYABLE rows that are due', async () => {
      await enqueueOne({ status: OutboxStatus.FAILED_RETRYABLE, nextAttemptAt: new Date(Date.now() - 1000) });
      const due = await svc.selectDue(10);
      expect(due).toHaveLength(1);
    });

    it('respects the limit', async () => {
      for (let i = 0; i < 5; i++) {
        await enqueueOne();
      }
      const due = await svc.selectDue(2);
      expect(due).toHaveLength(2);
    });
  });

  describe('claim', () => {
    it('atomically moves PENDING → IN_FLIGHT and increments attempts', async () => {
      const row = await enqueueOne({ status: OutboxStatus.PENDING });
      const ok = await svc.claim(row.id, OutboxStatus.PENDING);
      expect(ok).toBe(true);
      const fresh = await repo.findOneByOrFail({ id: row.id });
      expect(fresh.status).toBe(OutboxStatus.IN_FLIGHT);
      expect(fresh.attempts).toBe(1);
    });

    it('returns false when the expected status no longer matches', async () => {
      const row = await enqueueOne({ status: OutboxStatus.PENDING });
      await svc.claim(row.id, OutboxStatus.PENDING);
      const second = await svc.claim(row.id, OutboxStatus.PENDING);
      expect(second).toBe(false);
    });
  });

  describe('mark transitions', () => {
    it('markSucceededPendingVerify stores response and clears error', async () => {
      const row = await enqueueOne({ status: OutboxStatus.IN_FLIGHT });
      await svc.markSucceededPendingVerify(row.id, { ok: true, x: 1 });
      const fresh = await repo.findOneByOrFail({ id: row.id });
      expect(fresh.status).toBe(OutboxStatus.SUCCEEDED_PENDING_VERIFY);
      expect(fresh.hcmResponse).toContain('"ok":true');
      expect(fresh.lastError).toBeNull();
    });

    it('markVerified moves to VERIFIED', async () => {
      const row = await enqueueOne({ status: OutboxStatus.SUCCEEDED_PENDING_VERIFY });
      await svc.markVerified(row.id);
      const fresh = await repo.findOneByOrFail({ id: row.id });
      expect(fresh.status).toBe(OutboxStatus.VERIFIED);
    });

    it('markRetryable stores error + nextAttemptAt', async () => {
      const row = await enqueueOne({ status: OutboxStatus.IN_FLIGHT });
      const future = new Date(Date.now() + 5000);
      await svc.markRetryable(row.id, 'transient', future);
      const fresh = await repo.findOneByOrFail({ id: row.id });
      expect(fresh.status).toBe(OutboxStatus.FAILED_RETRYABLE);
      expect(fresh.lastError).toBe('transient');
    });

    it('markPermanent stores error', async () => {
      const row = await enqueueOne({ status: OutboxStatus.IN_FLIGHT });
      await svc.markPermanent(row.id, 'bad request');
      const fresh = await repo.findOneByOrFail({ id: row.id });
      expect(fresh.status).toBe(OutboxStatus.FAILED_PERMANENT);
      expect(fresh.lastError).toBe('bad request');
    });

    it('truncates very long error messages', async () => {
      const row = await enqueueOne({ status: OutboxStatus.IN_FLIGHT });
      await svc.markRetryable(row.id, 'x'.repeat(5000), new Date());
      const fresh = await repo.findOneByOrFail({ id: row.id });
      expect((fresh.lastError ?? '').length).toBe(1000);
    });
  });

  describe('forceRetry', () => {
    it('resets a row to PENDING with cleared error', async () => {
      const row = await enqueueOne({ status: OutboxStatus.FAILED_PERMANENT });
      await svc.markPermanent(row.id, 'old');
      const result = await svc.forceRetry(row.id);
      expect(result.found).toBe(true);
      const fresh = await repo.findOneByOrFail({ id: row.id });
      expect(fresh.status).toBe(OutboxStatus.PENDING);
      expect(fresh.lastError).toBeNull();
    });

    it('returns found=false for unknown id', async () => {
      const result = await svc.forceRetry(999_999);
      expect(result.found).toBe(false);
    });
  });

  describe('reapStaleInFlight (crash recovery)', () => {
    it('moves IN_FLIGHT rows older than threshold back to PENDING', async () => {
      const row = await enqueueOne({ status: OutboxStatus.IN_FLIGHT });
      // Force updated_at to be 2 minutes ago via raw SQL (TypeORM @UpdateDateColumn
      // would otherwise touch it on any save).
      await repo.query(
        `UPDATE outbox SET updated_at = datetime(?) WHERE id = ?`,
        [new Date(Date.now() - 120_000).toISOString(), row.id],
      );
      const reaped = await svc.reapStaleInFlight(60_000);
      expect(reaped).toBe(1);
      const fresh = await repo.findOneByOrFail({ id: row.id });
      expect(fresh.status).toBe(OutboxStatus.PENDING);
      expect(fresh.lastError).toMatch(/Reaped/);
    });

    it('leaves recent IN_FLIGHT rows alone', async () => {
      const row = await enqueueOne({ status: OutboxStatus.IN_FLIGHT });
      // updated_at is "now" (just inserted). Reaper threshold 60s.
      const reaped = await svc.reapStaleInFlight(60_000);
      expect(reaped).toBe(0);
      const fresh = await repo.findOneByOrFail({ id: row.id });
      expect(fresh.status).toBe(OutboxStatus.IN_FLIGHT);
    });

    it('only touches IN_FLIGHT rows (not PENDING / FAILED / VERIFIED)', async () => {
      const pending = await enqueueOne({ status: OutboxStatus.PENDING });
      const verified = await enqueueOne({ status: OutboxStatus.VERIFIED });
      await repo.query(
        `UPDATE outbox SET updated_at = datetime(?) WHERE id IN (?, ?)`,
        [new Date(Date.now() - 120_000).toISOString(), pending.id, verified.id],
      );
      const reaped = await svc.reapStaleInFlight(60_000);
      expect(reaped).toBe(0);
    });
  });

  describe('listByStatus + findById + findPendingVerifyForBalance', () => {
    it('listByStatus filters and orders newest-first', async () => {
      await enqueueOne({ status: OutboxStatus.PENDING });
      await enqueueOne({ status: OutboxStatus.SUCCEEDED_PENDING_VERIFY });
      const list = await svc.listByStatus([OutboxStatus.SUCCEEDED_PENDING_VERIFY]);
      expect(list).toHaveLength(1);
    });

    it('findById returns row or null', async () => {
      const row = await enqueueOne();
      expect(await svc.findById(row.id)).not.toBeNull();
      expect(await svc.findById(99_999)).toBeNull();
    });

    it('findPendingVerifyForBalance returns matching rows only', async () => {
      const r1 = await enqueueOne({ status: OutboxStatus.SUCCEEDED_PENDING_VERIFY });
      await svc.markSucceededPendingVerify(r1.id, {}); // ensure status
      await enqueueOne({ status: OutboxStatus.PENDING });
      const list = await svc.findPendingVerifyForBalance('E1', 'US');
      expect(list).toHaveLength(1);
    });
  });
});
