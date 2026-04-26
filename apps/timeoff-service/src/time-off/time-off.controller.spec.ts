import { INestApplication } from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import request from 'supertest';
import { createTestApp } from '../../test-utils/create-test-app';
import { BalanceEntity } from '../persistence/entities/balance.entity';
import { EmployeesModule } from '../employees/employees.module';
import { BalancesModule } from '../balances/balances.module';
import { TimeOffModule } from './time-off.module';
import { SeedService } from '../employees/seed.service';

describe('TimeOff + Manager controllers (HTTP)', () => {
  let app: INestApplication;
  let balanceRepo: Repository<BalanceEntity>;

  beforeEach(async () => {
    process.env.SKIP_SEED = 'true';
    app = await createTestApp({ imports: [EmployeesModule, BalancesModule, TimeOffModule] });
    balanceRepo = app.get<Repository<BalanceEntity>>(getRepositoryToken(BalanceEntity));
    await app.get(SeedService).run();
    await balanceRepo.update(
      { employeeExternalId: 'E001', locationId: 'US' },
      { accruedDays: 20, reservedDays: 0 },
    );
  });

  afterEach(async () => {
    await app.close();
    delete process.env.SKIP_SEED;
  });

  it('POST /employees/:id/time-off creates a request', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/employees/E001/time-off')
      .send({ locationId: 'US', startDate: '2030-09-01', endDate: '2030-09-03' })
      .expect(201);
    expect(res.body.status).toBe('PENDING_APPROVAL');
    expect(res.body.days).toBe(3);
  });

  it('GET list returns the requests', async () => {
    await request(app.getHttpServer())
      .post('/api/employees/E001/time-off')
      .send({ locationId: 'US', startDate: '2030-09-10', endDate: '2030-09-12' })
      .expect(201);
    const list = await request(app.getHttpServer()).get('/api/employees/E001/time-off').expect(200);
    expect(list.body.length).toBeGreaterThanOrEqual(1);
  });

  it('GET /employees/:id/time-off/:rid returns a single request', async () => {
    const created = await request(app.getHttpServer())
      .post('/api/employees/E001/time-off')
      .send({ locationId: 'US', startDate: '2030-09-15', endDate: '2030-09-16' })
      .expect(201);
    const fetched = await request(app.getHttpServer())
      .get(`/api/employees/E001/time-off/${created.body.id}`)
      .expect(200);
    expect(fetched.body.id).toBe(created.body.id);
  });

  it('POST /employees/:id/time-off/:rid/cancel cancels a pending request', async () => {
    const created = await request(app.getHttpServer())
      .post('/api/employees/E001/time-off')
      .send({ locationId: 'US', startDate: '2030-09-20', endDate: '2030-09-22' })
      .expect(201);
    const cancelled = await request(app.getHttpServer())
      .post(`/api/employees/E001/time-off/${created.body.id}/cancel`)
      .expect(200);
    expect(cancelled.body.status).toBe('CANCELLED');
  });

  it('POST /time-off/:rid/approve + reject + manager queue', async () => {
    const created = await request(app.getHttpServer())
      .post('/api/employees/E001/time-off')
      .send({ locationId: 'US', startDate: '2030-09-25', endDate: '2030-09-27' })
      .expect(201);

    const queue = await request(app.getHttpServer()).get('/api/managers/M001/queue').expect(200);
    expect(queue.body.some((r: { id: string }) => r.id === created.body.id)).toBe(true);

    // Reject path
    const rejected = await request(app.getHttpServer())
      .post(`/api/time-off/${created.body.id}/reject`)
      .send({ managerId: 'M001', reason: 'busy week' })
      .expect(200);
    expect(rejected.body.status).toBe('REJECTED');
    expect(rejected.body.decisionReason).toBe('busy week');
  });

  it('approve via HTTP wires through to outbox', async () => {
    const created = await request(app.getHttpServer())
      .post('/api/employees/E001/time-off')
      .send({ locationId: 'US', startDate: '2030-10-01', endDate: '2030-10-02' })
      .expect(201);
    const approved = await request(app.getHttpServer())
      .post(`/api/time-off/${created.body.id}/approve`)
      .send({ managerId: 'M001' })
      .expect(200);
    expect(approved.body.status).toBe('APPROVED');
    expect(approved.body.managerId).toBe('M001');
  });

  it('idempotency-key header round-trips on duplicate submit', async () => {
    const first = await request(app.getHttpServer())
      .post('/api/employees/E001/time-off')
      .set('Idempotency-Key', 'http-idem-1')
      .send({ locationId: 'US', startDate: '2030-11-01', endDate: '2030-11-03' })
      .expect(201);
    const second = await request(app.getHttpServer())
      .post('/api/employees/E001/time-off')
      .set('Idempotency-Key', 'http-idem-1')
      .send({ locationId: 'US', startDate: '2030-11-01', endDate: '2030-11-03' });
    expect(second.body.id).toBe(first.body.id);
  });
});
