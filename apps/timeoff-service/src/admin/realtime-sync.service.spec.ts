import { INestApplication } from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { createTestApp } from '../../test-utils/create-test-app';
import { BalanceEntity } from '../persistence/entities/balance.entity';
import { DriftEventEntity } from '../persistence/entities/drift-event.entity';
import { EmployeesModule } from '../employees/employees.module';
import { BalancesModule } from '../balances/balances.module';
import { HcmSyncModule } from '../hcm-sync/hcm-sync.module';
import { AdminModule } from './admin.module';
import { RealtimeSyncService } from './realtime-sync.service';
import { HcmClient } from '../hcm-sync/hcm.client';
import { SyncSource } from '@contracts';

describe('RealtimeSyncService — admin-driven single-row sync', () => {
  let app: INestApplication;
  let svc: RealtimeSyncService;
  let balanceRepo: Repository<BalanceEntity>;
  let driftRepo: Repository<DriftEventEntity>;
  let mockHcmGetBalance: jest.Mock;

  beforeEach(async () => {
    process.env.SKIP_SEED = 'true';
    mockHcmGetBalance = jest.fn();
    app = await createTestApp({
      imports: [EmployeesModule, BalancesModule, HcmSyncModule, AdminModule],
      customise: (b) =>
        b.overrideProvider(HcmClient).useValue({
          getBalance: mockHcmGetBalance,
          deduct: jest.fn(),
        }),
    });
    svc = app.get(RealtimeSyncService);
    balanceRepo = app.get<Repository<BalanceEntity>>(getRepositoryToken(BalanceEntity));
    driftRepo = app.get<Repository<DriftEventEntity>>(getRepositoryToken(DriftEventEntity));
  });

  afterEach(async () => {
    await app.close();
    delete process.env.SKIP_SEED;
  });

  async function seedBalance(accruedDays: number, reservedDays = 0): Promise<void> {
    await balanceRepo.save(
      balanceRepo.create({
        employeeExternalId: 'E1',
        locationId: 'US',
        accruedDays,
        reservedDays,
        version: 1,
        frozen: 0,
        frozenReason: null,
        lastHcmSyncAt: new Date(),
        lastHcmSyncSource: SyncSource.INITIAL,
      }),
    );
  }

  it('refresh — local matches HCM → no drift, no update needed', async () => {
    await seedBalance(10);
    mockHcmGetBalance.mockResolvedValue({
      ok: true,
      status: 200,
      body: { employeeId: 'E1', locationId: 'US', accruedDays: 10, asOf: new Date().toISOString() },
    });
    const r = await svc.refresh('E1', 'US');
    expect(r.drifted).toBe(false);
    expect(await driftRepo.count()).toBe(0);
  });

  it('refresh — HCM > local → INFO drift, balance updated', async () => {
    await seedBalance(10);
    mockHcmGetBalance.mockResolvedValue({
      ok: true,
      status: 200,
      body: { employeeId: 'E1', locationId: 'US', accruedDays: 15, asOf: new Date().toISOString() },
    });
    const r = await svc.refresh('E1', 'US');
    expect(r.drifted).toBe(true);
    expect(r.observedAccrued).toBe(15);
    const events = await driftRepo.find();
    expect(events).toHaveLength(1);
    expect(events[0]!.severity).toBe('INFO');
  });

  it('refresh — HCM < reserved → CRITICAL drift, balance frozen', async () => {
    await seedBalance(10, 7);
    mockHcmGetBalance.mockResolvedValue({
      ok: true,
      status: 200,
      body: { employeeId: 'E1', locationId: 'US', accruedDays: 5, asOf: new Date().toISOString() },
    });
    const r = await svc.refresh('E1', 'US');
    expect(r.drifted).toBe(true);
    expect(r.frozen).toBe(true);
    const bal = await balanceRepo.findOneByOrFail({ employeeExternalId: 'E1', locationId: 'US' });
    expect(bal.frozen).toBe(1);
    const events = await driftRepo.find();
    expect(events[0]!.severity).toBe('CRITICAL');
  });

  it('refresh — HCM unreachable → throws', async () => {
    await seedBalance(10);
    mockHcmGetBalance.mockResolvedValue({
      ok: false,
      kind: 'RETRYABLE',
      status: null,
      body: null,
      message: 'HCM down',
    });
    await expect(svc.refresh('E1', 'US')).rejects.toMatchObject({ message: expect.stringContaining('HCM') });
  });
});
