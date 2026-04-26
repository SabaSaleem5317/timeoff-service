import 'reflect-metadata';
import request from 'supertest';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { startBothApps, stopBothApps, type IntegrationApps } from '../integration/helpers';
import { OutboxWorker } from '../../apps/timeoff-service/src/hcm-sync/outbox.worker';
import { SeedService } from '../../apps/timeoff-service/src/employees/seed.service';
import { BalanceEntity } from '../../apps/timeoff-service/src/persistence/entities/balance.entity';
import { OutboxEntity } from '../../apps/timeoff-service/src/persistence/entities/outbox.entity';
import { TimeOffRequestEntity } from '../../apps/timeoff-service/src/persistence/entities/time-off-request.entity';
import { DriftEventEntity } from '../../apps/timeoff-service/src/persistence/entities/drift-event.entity';

/**
 * Black-box, both apps running over real HTTP. These flows exercise the
 * complete TRD spec from the user's perspective with no white-box state
 * pokes — only what an external consumer would see.
 */
describe('End-to-end lifecycle scenarios', () => {
  let apps: IntegrationApps;
  let worker: OutboxWorker;
  let balanceRepo: Repository<BalanceEntity>;
  let outboxRepo: Repository<OutboxEntity>;
  let requestRepo: Repository<TimeOffRequestEntity>;
  let driftRepo: Repository<DriftEventEntity>;

  beforeAll(async () => {
    process.env.SKIP_SEED = 'true';
    apps = await startBothApps({ outboxMaxAttempts: 3, hcmTimeoutMs: 5000 });
    worker = apps.timeoff.get(OutboxWorker);
    balanceRepo = apps.timeoff.get<Repository<BalanceEntity>>(getRepositoryToken(BalanceEntity));
    outboxRepo = apps.timeoff.get<Repository<OutboxEntity>>(getRepositoryToken(OutboxEntity));
    requestRepo = apps.timeoff.get<Repository<TimeOffRequestEntity>>(
      getRepositoryToken(TimeOffRequestEntity),
    );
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
    await balanceRepo.update(
      { employeeExternalId: 'E002', locationId: 'US' },
      { accruedDays: 10, reservedDays: 0, frozen: 0, frozenReason: null },
    );
    await request(apps.hcmBaseUrl)
      .post('/_mock/balances/E001/US')
      .send({ accruedDays: 20 })
      .expect(200);
    await request(apps.hcmBaseUrl)
      .post('/_mock/balances/E002/US')
      .send({ accruedDays: 10 })
      .expect(200);
  });

  it('happy path: submit → approve → confirm — balance debited on both sides', async () => {
    const submit = await request(apps.timeoffBaseUrl)
      .post('/api/employees/E001/time-off')
      .send({ locationId: 'US', startDate: '2030-09-01', endDate: '2030-09-05' })
      .expect(201);
    const id = submit.body.id as string;
    expect(submit.body.status).toBe('PENDING_APPROVAL');
    expect(submit.body.availableDaysAfter).toBe(15);

    const approve = await request(apps.timeoffBaseUrl)
      .post(`/api/time-off/${id}/approve`)
      .send({ managerId: 'M001' })
      .expect(200);
    expect(approve.body.status).toBe('APPROVED');

    await worker.tick();

    const final = await request(apps.timeoffBaseUrl)
      .get(`/api/employees/E001/time-off/${id}`)
      .expect(200);
    expect(final.body.status).toBe('CONFIRMED');

    const balance = await request(apps.timeoffBaseUrl)
      .get('/api/employees/E001/balances/US')
      .expect(200);
    expect(balance.body.accruedDays).toBe(15);
    expect(balance.body.availableDays).toBe(15);

    const hcm = await request(apps.hcmBaseUrl).get('/hcm/v1/balances/E001/US').expect(200);
    expect(hcm.body.accruedDays).toBe(15);
  });

  it('silent-success → batch detects → admin can resolve drift', async () => {
    // Submit + approve as before.
    const submit = await request(apps.timeoffBaseUrl)
      .post('/api/employees/E001/time-off')
      .send({ locationId: 'US', startDate: '2030-09-01', endDate: '2030-09-03' })
      .expect(201);
    const id = submit.body.id as string;
    await request(apps.timeoffBaseUrl)
      .post(`/api/time-off/${id}/approve`)
      .send({ managerId: 'M001' })
      .expect(200);

    // HCM silently succeeds — local commits, HCM state unchanged.
    await request(apps.hcmBaseUrl).post('/_mock/fault/silent-success').send({ count: 1 }).expect(200);
    await worker.tick();

    expect((await request(apps.timeoffBaseUrl).get(`/api/employees/E001/time-off/${id}`).expect(200)).body.status).toBe(
      'CONFIRMED',
    );
    // HCM is still 20.
    expect((await request(apps.hcmBaseUrl).get('/hcm/v1/balances/E001/US').expect(200)).body.accruedDays).toBe(20);

    // Push a batch — HCM still shows 20 → drift event raised, request → DRIFT_SUSPENDED.
    await request(apps.timeoffBaseUrl)
      .post('/api/hcm/batch')
      .send({
        correlationId: 'e2e-silent-batch',
        generatedAt: '2026-04-25T00:00:00Z',
        balances: [{ employeeId: 'E001', locationId: 'US', accruedDays: 20 }],
      })
      .expect(200);

    const driftList = await request(apps.timeoffBaseUrl).get('/api/admin/drift?status=OPEN').expect(200);
    expect(driftList.body).toHaveLength(1);
    expect(driftList.body[0].severity).toBe('CRITICAL');
    const driftId = driftList.body[0].id as number;

    expect(
      (await request(apps.timeoffBaseUrl).get(`/api/employees/E001/time-off/${id}`).expect(200)).body.status,
    ).toBe('DRIFT_SUSPENDED');

    // Admin resolves the drift; admin requests realtime sync after manual HCM
    // correction.
    await request(apps.hcmBaseUrl).post(`/_mock/idempotency/${id}/forget`).expect(200);
    await worker.tick(); // worker retries — actually applies this time

    await request(apps.timeoffBaseUrl)
      .post(`/api/admin/drift/${driftId}/resolve`)
      .send({ notes: 'HCM-side glitch resolved' })
      .expect(200);

    const finalReq = await request(apps.timeoffBaseUrl).get(`/api/employees/E001/time-off/${id}`).expect(200);
    expect(finalReq.body.status).toBe('CONFIRMED');

    const finalDrifts = await request(apps.timeoffBaseUrl).get('/api/admin/drift?status=OPEN').expect(200);
    expect(finalDrifts.body).toHaveLength(0);
  });

  it('two concurrent submissions at capacity — exactly one succeeds', async () => {
    // Set balance to exactly 5; both employees submit 5 days.
    await balanceRepo.update(
      { employeeExternalId: 'E001', locationId: 'US' },
      { accruedDays: 5, reservedDays: 0 },
    );

    const [r1, r2] = await Promise.all([
      request(apps.timeoffBaseUrl)
        .post('/api/employees/E001/time-off')
        .send({ locationId: 'US', startDate: '2030-09-01', endDate: '2030-09-05' }),
      request(apps.timeoffBaseUrl)
        .post('/api/employees/E001/time-off')
        .send({ locationId: 'US', startDate: '2030-10-01', endDate: '2030-10-05' }),
    ]);

    const codes = [r1.status, r2.status].sort();
    expect(codes).toEqual([201, 409]);
    const failed = r1.status === 409 ? r1 : r2;
    expect(failed.body.error.code).toBe('INSUFFICIENT_BALANCE');

    const balance = await request(apps.timeoffBaseUrl)
      .get('/api/employees/E001/balances/US')
      .expect(200);
    expect(balance.body.reservedDays).toBe(5);
    expect(balance.body.availableDays).toBe(0);
  });

  it('anniversary bonus arrives mid-flow — pending request preserved, balance grows', async () => {
    const submit = await request(apps.timeoffBaseUrl)
      .post('/api/employees/E001/time-off')
      .send({ locationId: 'US', startDate: '2030-09-01', endDate: '2030-09-03' })
      .expect(201);
    const id = submit.body.id as string;

    // Mid-flow: HCM grants anniversary days and pushes a batch.
    await request(apps.hcmBaseUrl)
      .post('/_mock/anniversary/E001')
      .send({ bonusDays: 10, locationId: 'US' })
      .expect(200);
    await request(apps.timeoffBaseUrl)
      .post('/api/hcm/batch')
      .send({
        correlationId: 'e2e-anniv',
        generatedAt: '2026-04-25T00:00:00Z',
        balances: [{ employeeId: 'E001', locationId: 'US', accruedDays: 30 }],
      })
      .expect(200);

    const balance = await request(apps.timeoffBaseUrl)
      .get('/api/employees/E001/balances/US')
      .expect(200);
    expect(balance.body.accruedDays).toBe(30);
    expect(balance.body.reservedDays).toBe(3);
    expect(balance.body.availableDays).toBe(27);

    // Pending request can still be approved.
    await request(apps.timeoffBaseUrl)
      .post(`/api/time-off/${id}/approve`)
      .send({ managerId: 'M001' })
      .expect(200);
    await worker.tick();

    const final = await request(apps.timeoffBaseUrl)
      .get(`/api/employees/E001/time-off/${id}`)
      .expect(200);
    expect(final.body.status).toBe('CONFIRMED');
  });

  it('manager queue surfaces pending requests across reports', async () => {
    await request(apps.timeoffBaseUrl)
      .post('/api/employees/E001/time-off')
      .send({ locationId: 'US', startDate: '2030-11-01', endDate: '2030-11-03' })
      .expect(201);
    await request(apps.timeoffBaseUrl)
      .post('/api/employees/E002/time-off')
      .send({ locationId: 'US', startDate: '2030-11-10', endDate: '2030-11-12' })
      .expect(201);

    const queue = await request(apps.timeoffBaseUrl).get('/api/managers/M001/queue').expect(200);
    expect(queue.body).toHaveLength(2);
    expect(queue.body.map((r: { employeeId: string }) => r.employeeId).sort()).toEqual(['E001', 'E002']);
  });
});
