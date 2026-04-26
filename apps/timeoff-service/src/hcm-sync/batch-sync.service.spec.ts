import { INestApplication } from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { createTestApp } from '../../test-utils/create-test-app';
import { BalanceEntity } from '../persistence/entities/balance.entity';
import { DriftEventEntity } from '../persistence/entities/drift-event.entity';
import { EmployeesModule } from '../employees/employees.module';
import { BalancesModule } from '../balances/balances.module';
import { HcmSyncModule } from './hcm-sync.module';
import { BatchSyncService } from './batch-sync.service';
import { DriftDetectionService } from './drift-detection.service';
import { DriftDetectionSource, DriftSeverity, DriftStatus, SyncSource } from '@contracts';

describe('BatchSyncService — S1..S6 reconciliation cases', () => {
  let app: INestApplication;
  let svc: BatchSyncService;
  let drift: DriftDetectionService;
  let balanceRepo: Repository<BalanceEntity>;
  let driftRepo: Repository<DriftEventEntity>;

  beforeEach(async () => {
    process.env.SKIP_SEED = 'true';
    app = await createTestApp({ imports: [EmployeesModule, BalancesModule, HcmSyncModule] });
    svc = app.get(BatchSyncService);
    drift = app.get(DriftDetectionService);
    balanceRepo = app.get<Repository<BalanceEntity>>(getRepositoryToken(BalanceEntity));
    driftRepo = app.get<Repository<DriftEventEntity>>(getRepositoryToken(DriftEventEntity));
  });

  afterEach(async () => {
    await app.close();
    delete process.env.SKIP_SEED;
  });

  async function seedLocal(opts: {
    employeeId?: string;
    locationId?: string;
    accruedDays: number;
    reservedDays?: number;
  }): Promise<void> {
    await balanceRepo.save(
      balanceRepo.create({
        employeeExternalId: opts.employeeId ?? 'E1',
        locationId: opts.locationId ?? 'US',
        accruedDays: opts.accruedDays,
        reservedDays: opts.reservedDays ?? 0,
        version: 1,
        frozen: 0,
        frozenReason: null,
        lastHcmSyncAt: new Date(),
        lastHcmSyncSource: SyncSource.INITIAL,
      }),
    );
  }

  describe('S1 — unchanged balance', () => {
    it('produces NO drift events when batch matches local', async () => {
      await seedLocal({ accruedDays: 10 });
      const summary = await svc.ingest({
        correlationId: 'b1',
        generatedAt: '2026-04-25T00:00:00Z',
        balances: [{ employeeId: 'E1', locationId: 'US', accruedDays: 10 }],
      });
      expect(summary.driftsDetected).toBe(0);
      expect(summary.recordsUpdated).toBe(1);
      expect(await driftRepo.count()).toBe(0);
    });
  });

  describe('S2 — anniversary bonus (accrued increases)', () => {
    it('updates accrued, raises INFO drift, does NOT freeze', async () => {
      await seedLocal({ accruedDays: 10, reservedDays: 3 });
      const summary = await svc.ingest({
        correlationId: 'b2',
        generatedAt: '2026-04-25T00:00:00Z',
        balances: [{ employeeId: 'E1', locationId: 'US', accruedDays: 15 }],
      });
      expect(summary.driftsDetected).toBe(1);
      const bal = await balanceRepo.findOneByOrFail({ employeeExternalId: 'E1', locationId: 'US' });
      expect(bal.accruedDays).toBe(15);
      expect(bal.reservedDays).toBe(3);
      expect(bal.frozen).toBe(0);
      const events = await drift.list();
      expect(events).toHaveLength(1);
      expect(events[0]!.severity).toBe(DriftSeverity.INFO);
    });
  });

  describe('S3 — clawback above reserved', () => {
    it('updates accrued, raises WARN drift, does NOT freeze', async () => {
      await seedLocal({ accruedDays: 10, reservedDays: 3 });
      const summary = await svc.ingest({
        correlationId: 'b3',
        generatedAt: '2026-04-25T00:00:00Z',
        balances: [{ employeeId: 'E1', locationId: 'US', accruedDays: 5 }],
      });
      expect(summary.driftsDetected).toBe(1);
      const bal = await balanceRepo.findOneByOrFail({ employeeExternalId: 'E1', locationId: 'US' });
      expect(bal.accruedDays).toBe(5);
      expect(bal.reservedDays).toBe(3);
      expect(bal.frozen).toBe(0);
      const events = await drift.list();
      expect(events[0]!.severity).toBe(DriftSeverity.WARN);
    });
  });

  describe('S4 — clawback BELOW reserved', () => {
    it('updates accrued, FREEZES the balance, raises CRITICAL drift', async () => {
      await seedLocal({ accruedDays: 10, reservedDays: 7 });
      const summary = await svc.ingest({
        correlationId: 'b4',
        generatedAt: '2026-04-25T00:00:00Z',
        balances: [{ employeeId: 'E1', locationId: 'US', accruedDays: 5 }],
      });
      expect(summary.driftsDetected).toBe(1);
      const bal = await balanceRepo.findOneByOrFail({ employeeExternalId: 'E1', locationId: 'US' });
      expect(bal.accruedDays).toBe(5);
      expect(bal.reservedDays).toBe(7);
      expect(bal.frozen).toBe(1);
      expect(bal.frozenReason).toMatch(/below reserved/);
      const events = await drift.list();
      expect(events[0]!.severity).toBe(DriftSeverity.CRITICAL);
    });
  });

  describe('S5 — new (employee, location)', () => {
    it('creates the balance row from batch with reserved=0', async () => {
      const summary = await svc.ingest({
        correlationId: 'b5',
        generatedAt: '2026-04-25T00:00:00Z',
        balances: [{ employeeId: 'E_NEW', locationId: 'US', accruedDays: 12 }],
      });
      expect(summary.recordsCreated).toBe(1);
      expect(summary.recordsUpdated).toBe(0);
      expect(summary.driftsDetected).toBe(0);
      const bal = await balanceRepo.findOneByOrFail({ employeeExternalId: 'E_NEW', locationId: 'US' });
      expect(bal.accruedDays).toBe(12);
      expect(bal.reservedDays).toBe(0);
    });
  });

  describe('S6 — batch idempotency', () => {
    it('replaying the same correlationId returns the original summary unchanged', async () => {
      await seedLocal({ accruedDays: 10 });
      const first = await svc.ingest({
        correlationId: 'b6-replay',
        generatedAt: '2026-04-25T00:00:00Z',
        balances: [{ employeeId: 'E1', locationId: 'US', accruedDays: 15 }],
      });
      const beforeRepeatDrifts = await driftRepo.count();
      const second = await svc.ingest({
        correlationId: 'b6-replay',
        generatedAt: '2026-04-25T00:00:00Z',
        balances: [{ employeeId: 'E1', locationId: 'US', accruedDays: 99 }], // body differs but key replays
      });
      expect(second.syncId).toBe(first.syncId);
      expect(second.driftsDetected).toBe(first.driftsDetected);
      // No new drift created on replay.
      expect(await driftRepo.count()).toBe(beforeRepeatDrifts);
      // Balance was NOT updated to 99.
      const bal = await balanceRepo.findOneByOrFail({ employeeExternalId: 'E1', locationId: 'US' });
      expect(bal.accruedDays).toBe(15);
    });
  });

  describe('mixed batch with multiple rows', () => {
    it('records counts and processes each row independently', async () => {
      await seedLocal({ employeeId: 'E1', locationId: 'US', accruedDays: 10 });
      await seedLocal({ employeeId: 'E2', locationId: 'US', accruedDays: 8, reservedDays: 5 });
      const summary = await svc.ingest({
        correlationId: 'b-mix',
        generatedAt: '2026-04-25T00:00:00Z',
        balances: [
          { employeeId: 'E1', locationId: 'US', accruedDays: 10 }, // unchanged
          { employeeId: 'E2', locationId: 'US', accruedDays: 3 }, // CRITICAL: accrued < reserved
          { employeeId: 'E3', locationId: 'UK', accruedDays: 5 }, // new
        ],
      });
      expect(summary.recordsReceived).toBe(3);
      expect(summary.recordsCreated).toBe(1);
      expect(summary.recordsUpdated).toBe(2);
      expect(summary.driftsDetected).toBe(1);
    });
  });
});

describe('DriftDetectionService', () => {
  let app: INestApplication;
  let drift: DriftDetectionService;

  beforeEach(async () => {
    process.env.SKIP_SEED = 'true';
    app = await createTestApp({ imports: [EmployeesModule, BalancesModule, HcmSyncModule] });
    drift = app.get(DriftDetectionService);
  });

  afterEach(async () => {
    await app.close();
    delete process.env.SKIP_SEED;
  });

  it('raise + list round-trip', async () => {
    const ev = await drift.raise({
      employeeId: 'E1',
      locationId: 'US',
      source: DriftDetectionSource.BATCH,
      expectedAccrued: 10,
      observedAccrued: 5,
      reservedAtDetection: 7,
      severity: DriftSeverity.CRITICAL,
    });
    expect(ev.id).toBeGreaterThan(0);
    const list = await drift.list();
    expect(list).toHaveLength(1);
  });

  it('list filters by status', async () => {
    await drift.raise({
      employeeId: 'E1',
      locationId: 'US',
      source: DriftDetectionSource.BATCH,
      expectedAccrued: 10,
      observedAccrued: 9,
      reservedAtDetection: 0,
      severity: DriftSeverity.INFO,
    });
    expect(await drift.list([DriftStatus.OPEN])).toHaveLength(1);
    expect(await drift.list([DriftStatus.RESOLVED])).toHaveLength(0);
  });

  it('setStatus to RESOLVED stamps resolved_at', async () => {
    const ev = await drift.raise({
      employeeId: 'E1',
      locationId: 'US',
      source: DriftDetectionSource.BATCH,
      expectedAccrued: 10,
      observedAccrued: 9,
      reservedAtDetection: 0,
      severity: DriftSeverity.INFO,
    });
    const updated = await drift.setStatus(ev.id, DriftStatus.RESOLVED, 'looks fine');
    expect(updated.status).toBe(DriftStatus.RESOLVED);
    expect(updated.resolvedAt).not.toBeNull();
    expect(updated.notes).toBe('looks fine');
  });

  it('setStatus on missing id throws DRIFT_NOT_FOUND', async () => {
    await expect(drift.setStatus(999, DriftStatus.RESOLVED)).rejects.toMatchObject({
      code: 'DRIFT_NOT_FOUND',
    });
  });
});
