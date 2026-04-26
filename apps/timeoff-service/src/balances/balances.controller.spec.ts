import { INestApplication } from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import request from 'supertest';
import { createTestApp } from '../../test-utils/create-test-app';
import { BalanceEntity } from '../persistence/entities/balance.entity';
import { EmployeesModule } from '../employees/employees.module';
import { BalancesModule } from './balances.module';
import { SyncSource } from '@contracts';

describe('BalancesController (HTTP)', () => {
  let app: INestApplication;
  let repo: Repository<BalanceEntity>;

  beforeEach(async () => {
    process.env.SKIP_SEED = 'true';
    app = await createTestApp({ imports: [EmployeesModule, BalancesModule] });
    repo = app.get<Repository<BalanceEntity>>(getRepositoryToken(BalanceEntity));
    await repo.save([
      repo.create({
        employeeExternalId: 'E1',
        locationId: 'US',
        accruedDays: 10,
        reservedDays: 3,
        version: 1,
        frozen: 0,
        frozenReason: null,
        lastHcmSyncAt: new Date(),
        lastHcmSyncSource: SyncSource.INITIAL,
      }),
      repo.create({
        employeeExternalId: 'E1',
        locationId: 'UK',
        accruedDays: 8,
        reservedDays: 0,
        version: 1,
        frozen: 0,
        frozenReason: null,
        lastHcmSyncAt: new Date(),
        lastHcmSyncSource: SyncSource.INITIAL,
      }),
    ]);
  });

  afterEach(async () => {
    await app.close();
    delete process.env.SKIP_SEED;
  });

  it('GET /api/employees/:id/balances returns derived availableDays', async () => {
    const res = await request(app.getHttpServer()).get('/api/employees/E1/balances').expect(200);
    expect(res.body.employeeId).toBe('E1');
    expect(res.body.balances).toHaveLength(2);
    const us = res.body.balances.find((b: { locationId: string }) => b.locationId === 'US');
    expect(us.availableDays).toBe(7);
    expect(us.frozen).toBe(false);
  });

  it('GET /api/employees/:id/balances/:loc returns one balance', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/employees/E1/balances/US')
      .expect(200);
    expect(res.body.accruedDays).toBe(10);
    expect(res.body.reservedDays).toBe(3);
    expect(res.body.availableDays).toBe(7);
  });

  it('GET unknown balance returns 404 with BALANCE_NOT_FOUND', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/employees/E_NONE/balances/US')
      .expect(404);
    expect(res.body.error.code).toBe('BALANCE_NOT_FOUND');
  });
});
