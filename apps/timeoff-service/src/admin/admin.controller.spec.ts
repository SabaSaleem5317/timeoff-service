import { INestApplication } from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import request from 'supertest';
import { createTestApp } from '../../test-utils/create-test-app';
import { BalanceEntity } from '../persistence/entities/balance.entity';
import { OutboxEntity } from '../persistence/entities/outbox.entity';
import { DriftEventEntity } from '../persistence/entities/drift-event.entity';
import { EmployeesModule } from '../employees/employees.module';
import { BalancesModule } from '../balances/balances.module';
import { HcmSyncModule } from '../hcm-sync/hcm-sync.module';
import { AdminModule } from './admin.module';
import { HcmClient } from '../hcm-sync/hcm.client';
import {
  DriftDetectionSource,
  DriftSeverity,
  OutboxOperationType,
  OutboxStatus,
  SyncSource,
} from '@contracts';

describe('AdminController — drift, outbox, unfreeze (S11)', () => {
  let app: INestApplication;
  let balanceRepo: Repository<BalanceEntity>;
  let outboxRepo: Repository<OutboxEntity>;
  let driftRepo: Repository<DriftEventEntity>;

  beforeEach(async () => {
    process.env.SKIP_SEED = 'true';
    app = await createTestApp({
      imports: [EmployeesModule, BalancesModule, HcmSyncModule, AdminModule],
      customise: (b) =>
        b.overrideProvider(HcmClient).useValue({
          getBalance: jest.fn(),
          deduct: jest.fn(),
        }),
    });
    balanceRepo = app.get<Repository<BalanceEntity>>(getRepositoryToken(BalanceEntity));
    outboxRepo = app.get<Repository<OutboxEntity>>(getRepositoryToken(OutboxEntity));
    driftRepo = app.get<Repository<DriftEventEntity>>(getRepositoryToken(DriftEventEntity));
  });

  afterEach(async () => {
    await app.close();
    delete process.env.SKIP_SEED;
  });

  async function seedBalance(opts: { accrued: number; reserved?: number; frozen?: boolean }): Promise<void> {
    await balanceRepo.save(
      balanceRepo.create({
        employeeExternalId: 'E1',
        locationId: 'US',
        accruedDays: opts.accrued,
        reservedDays: opts.reserved ?? 0,
        version: 1,
        frozen: opts.frozen ? 1 : 0,
        frozenReason: opts.frozen ? 'test' : null,
        lastHcmSyncAt: new Date(),
        lastHcmSyncSource: SyncSource.INITIAL,
      }),
    );
  }

  async function seedDrift(opts: { severity: DriftSeverity }): Promise<DriftEventEntity> {
    return driftRepo.save(
      driftRepo.create({
        employeeExternalId: 'E1',
        locationId: 'US',
        detectionSource: DriftDetectionSource.BATCH,
        expectedAccrued: 10,
        observedAccrued: 5,
        reservedAtDetection: 3,
        severity: opts.severity,
        status: 'OPEN' as never,
        relatedOutboxId: null,
        notes: null,
        resolvedAt: null,
      }),
    );
  }

  let outboxKeyCounter = 0;
  async function seedOutbox(status: OutboxStatus): Promise<OutboxEntity> {
    outboxKeyCounter += 1;
    return outboxRepo.save(
      outboxRepo.create({
        operationType: OutboxOperationType.HCM_DEDUCT,
        requestId: `fake-req-${outboxKeyCounter}`,
        employeeExternalId: 'E1',
        locationId: 'US',
        days: 3,
        idempotencyKey: `key-${Date.now()}-${outboxKeyCounter}`,
        status,
        attempts: status === OutboxStatus.FAILED_PERMANENT ? 5 : 0,
        nextAttemptAt: new Date(Date.now() + 60_000),
        lastError: null,
        hcmResponse: null,
      }),
    );
  }

  describe('drift list/resolve', () => {
    it('GET /api/admin/drift returns all drift events', async () => {
      await seedDrift({ severity: DriftSeverity.CRITICAL });
      await seedDrift({ severity: DriftSeverity.WARN });
      const res = await request(app.getHttpServer()).get('/api/admin/drift').expect(200);
      expect(res.body).toHaveLength(2);
    });

    it('GET /api/admin/drift?status=OPEN filters by status', async () => {
      const ev = await seedDrift({ severity: DriftSeverity.WARN });
      await request(app.getHttpServer())
        .post(`/api/admin/drift/${ev.id}/resolve`)
        .send({ notes: 'fixed' })
        .expect(200);
      const open = await request(app.getHttpServer()).get('/api/admin/drift?status=OPEN').expect(200);
      const resolved = await request(app.getHttpServer()).get('/api/admin/drift?status=RESOLVED').expect(200);
      expect(open.body).toHaveLength(0);
      expect(resolved.body).toHaveLength(1);
    });

    it('POST /api/admin/drift/:id/acknowledge moves to ACKNOWLEDGED', async () => {
      const ev = await seedDrift({ severity: DriftSeverity.INFO });
      const res = await request(app.getHttpServer())
        .post(`/api/admin/drift/${ev.id}/acknowledge`)
        .send({ notes: 'noted' })
        .expect(200);
      expect(res.body.status).toBe('ACKNOWLEDGED');
    });

    it('POST /api/admin/drift/:id/resolve marks resolved with timestamp', async () => {
      const ev = await seedDrift({ severity: DriftSeverity.WARN });
      const res = await request(app.getHttpServer())
        .post(`/api/admin/drift/${ev.id}/resolve`)
        .send({ notes: 'fixed via HCM correction' })
        .expect(200);
      expect(res.body.status).toBe('RESOLVED');
      expect(res.body.resolvedAt).not.toBeNull();
      expect(res.body.notes).toBe('fixed via HCM correction');
    });

    it('POST /api/admin/drift/:id/resolve returns 404 for unknown id', async () => {
      await request(app.getHttpServer()).post('/api/admin/drift/9999/resolve').send({}).expect(404);
    });
  });

  describe('S11 — unfreeze', () => {
    it('POST /api/admin/balances/:emp/:loc/unfreeze succeeds when invariant holds', async () => {
      await seedBalance({ accrued: 10, reserved: 3, frozen: true });
      const res = await request(app.getHttpServer())
        .post('/api/admin/balances/E1/US/unfreeze')
        .send({ reason: 'HCM admin restored' })
        .expect(200);
      expect(res.body.ok).toBe(true);
      const bal = await balanceRepo.findOneByOrFail({ employeeExternalId: 'E1', locationId: 'US' });
      expect(bal.frozen).toBe(0);
    });

    it('refuses to unfreeze when invariant still violated (accrued < reserved)', async () => {
      await seedBalance({ accrued: 2, reserved: 5, frozen: true });
      const res = await request(app.getHttpServer())
        .post('/api/admin/balances/E1/US/unfreeze')
        .send({})
        .expect(409);
      expect(res.body.error.code).toBe('CANNOT_UNFREEZE_INVARIANT_BROKEN');
    });

    it('returns 404 when balance row does not exist', async () => {
      await request(app.getHttpServer())
        .post('/api/admin/balances/E_NOPE/US/unfreeze')
        .send({})
        .expect(404);
    });
  });

  describe('outbox admin', () => {
    it('GET /api/admin/outbox returns active outbox rows', async () => {
      await seedOutbox(OutboxStatus.PENDING);
      await seedOutbox(OutboxStatus.FAILED_PERMANENT);
      const res = await request(app.getHttpServer()).get('/api/admin/outbox').expect(200);
      expect(res.body.length).toBeGreaterThanOrEqual(2);
    });

    it('GET /api/admin/outbox?status=FAILED_PERMANENT filters', async () => {
      await seedOutbox(OutboxStatus.PENDING);
      await seedOutbox(OutboxStatus.FAILED_PERMANENT);
      const res = await request(app.getHttpServer())
        .get('/api/admin/outbox?status=FAILED_PERMANENT')
        .expect(200);
      expect(res.body).toHaveLength(1);
      expect(res.body[0].status).toBe('FAILED_PERMANENT');
    });

    it('POST /api/admin/outbox/:id/retry resets to PENDING', async () => {
      const ob = await seedOutbox(OutboxStatus.FAILED_PERMANENT);
      await request(app.getHttpServer()).post(`/api/admin/outbox/${ob.id}/retry`).expect(200);
      const fresh = await outboxRepo.findOneByOrFail({ id: ob.id });
      expect(fresh.status).toBe(OutboxStatus.PENDING);
      expect(fresh.lastError).toBeNull();
    });

    it('POST /api/admin/outbox/:id/retry returns 404 for unknown id', async () => {
      await request(app.getHttpServer()).post('/api/admin/outbox/99999/retry').expect(404);
    });
  });
});
