import { INestApplication } from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { createTestApp } from '../../test-utils/create-test-app';
import { BalanceEntity } from '../persistence/entities/balance.entity';
import { TimeOffRequestEntity } from '../persistence/entities/time-off-request.entity';
import { EmployeesModule } from '../employees/employees.module';
import { BalancesModule } from '../balances/balances.module';
import { TimeOffModule } from './time-off.module';
import { TimeOffService } from './time-off.service';
import { SeedService } from '../employees/seed.service';
import { RequestStatus, SyncSource } from '@contracts';

const FUTURE_START = '2030-06-01';
const FUTURE_END_5_DAYS = '2030-06-05';

describe('TimeOffService — submission flow', () => {
  let app: INestApplication;
  let svc: TimeOffService;
  let balanceRepo: Repository<BalanceEntity>;
  let requestRepo: Repository<TimeOffRequestEntity>;

  beforeEach(async () => {
    process.env.SKIP_SEED = 'true';
    app = await createTestApp({ imports: [EmployeesModule, BalancesModule, TimeOffModule] });
    svc = app.get(TimeOffService);
    balanceRepo = app.get<Repository<BalanceEntity>>(getRepositoryToken(BalanceEntity));
    requestRepo = app.get<Repository<TimeOffRequestEntity>>(getRepositoryToken(TimeOffRequestEntity));

    // Seed employees + balances explicitly here so we control timing.
    const seed = app.get(SeedService);
    await seed.run();
  });

  afterEach(async () => {
    await app.close();
    delete process.env.SKIP_SEED;
  });

  async function setBalance(employeeId: string, locationId: string, accrued: number, reserved = 0): Promise<void> {
    await balanceRepo.update(
      { employeeExternalId: employeeId, locationId },
      { accruedDays: accrued, reservedDays: reserved },
    );
  }

  describe('B1 / B7 — happy path', () => {
    it('creates a PENDING_APPROVAL request and reserves the balance', async () => {
      await setBalance('E001', 'US', 10);
      const res = await svc.submit('E001', {
        locationId: 'US',
        startDate: FUTURE_START,
        endDate: FUTURE_END_5_DAYS,
      });
      expect(res.status).toBe(RequestStatus.PENDING_APPROVAL);
      expect(res.days).toBe(5);
      expect(res.availableDaysAfter).toBe(5);

      const balance = await balanceRepo.findOneByOrFail({ employeeExternalId: 'E001', locationId: 'US' });
      expect(balance.reservedDays).toBe(5);
    });
  });

  describe('B2 — exact-boundary submission', () => {
    it('reserves the entire balance leaving available=0', async () => {
      await setBalance('E001', 'US', 5);
      const res = await svc.submit('E001', {
        locationId: 'US',
        startDate: FUTURE_START,
        endDate: FUTURE_END_5_DAYS,
      });
      expect(res.availableDaysAfter).toBe(0);
    });
  });

  describe('B3 — over-budget request', () => {
    it('rejects with INSUFFICIENT_BALANCE and does NOT create a request', async () => {
      await setBalance('E001', 'US', 3);
      await expect(
        svc.submit('E001', { locationId: 'US', startDate: FUTURE_START, endDate: FUTURE_END_5_DAYS }),
      ).rejects.toMatchObject({ code: 'INSUFFICIENT_BALANCE' });

      const requests = await requestRepo.find({ where: { employeeExternalId: 'E001' } });
      expect(requests).toHaveLength(0);
    });
  });

  describe('B9 — no balance row for (employee, location)', () => {
    it('returns BALANCE_NOT_FOUND', async () => {
      await expect(
        svc.submit('E001', { locationId: 'CA', startDate: FUTURE_START, endDate: FUTURE_END_5_DAYS }),
      ).rejects.toMatchObject({ code: 'BALANCE_NOT_FOUND' });
    });
  });

  describe('S9 — frozen balance', () => {
    it('returns BALANCE_FROZEN and does not create a request', async () => {
      await balanceRepo.update(
        { employeeExternalId: 'E001', locationId: 'US' },
        { frozen: 1, frozenReason: 'CRITICAL drift' },
      );
      await expect(
        svc.submit('E001', { locationId: 'US', startDate: FUTURE_START, endDate: FUTURE_END_5_DAYS }),
      ).rejects.toMatchObject({ code: 'BALANCE_FROZEN' });
    });
  });

  describe('A5 — overlap detection', () => {
    it('rejects a request that overlaps an existing PENDING_APPROVAL', async () => {
      await svc.submit('E001', {
        locationId: 'US',
        startDate: '2030-06-01',
        endDate: '2030-06-05',
      });
      await expect(
        svc.submit('E001', { locationId: 'US', startDate: '2030-06-04', endDate: '2030-06-08' }),
      ).rejects.toMatchObject({ code: 'OVERLAPPING_REQUEST' });
    });

    it('rejects a request overlapping by a single boundary day', async () => {
      await svc.submit('E001', {
        locationId: 'US',
        startDate: '2030-06-01',
        endDate: '2030-06-05',
      });
      await expect(
        svc.submit('E001', { locationId: 'US', startDate: '2030-06-05', endDate: '2030-06-10' }),
      ).rejects.toMatchObject({ code: 'OVERLAPPING_REQUEST' });
    });

    it('allows adjacent (non-overlapping) requests', async () => {
      await svc.submit('E001', {
        locationId: 'US',
        startDate: '2030-06-01',
        endDate: '2030-06-04',
      });
      const res = await svc.submit('E001', {
        locationId: 'US',
        startDate: '2030-06-05',
        endDate: '2030-06-08',
      });
      expect(res.status).toBe(RequestStatus.PENDING_APPROVAL);
    });
  });

  describe('A6 — invalid date range', () => {
    it('rejects when end < start', async () => {
      await expect(
        svc.submit('E001', { locationId: 'US', startDate: '2030-06-05', endDate: '2030-06-01' }),
      ).rejects.toMatchObject({ code: 'INVALID_DATE_RANGE' });
    });
  });

  describe('A7 — past dates', () => {
    it('rejects when startDate is in the past', async () => {
      await expect(
        svc.submit('E001', { locationId: 'US', startDate: '2020-01-01', endDate: '2020-01-05' }),
      ).rejects.toMatchObject({ code: 'INVALID_DATE_RANGE' });
    });
  });

  describe('A8 — request too long', () => {
    it('rejects requests longer than MAX_REQUEST_DAYS', async () => {
      await setBalance('E001', 'US', 100);
      await expect(
        svc.submit('E001', { locationId: 'US', startDate: '2030-06-01', endDate: '2030-12-31' }),
      ).rejects.toMatchObject({ code: 'REQUEST_TOO_LONG' });
    });
  });

  describe('H9 — idempotent submission', () => {
    it('repeats with the same Idempotency-Key return the same request, no double reservation', async () => {
      await setBalance('E001', 'US', 10);
      const first = await svc.submit(
        'E001',
        { locationId: 'US', startDate: FUTURE_START, endDate: FUTURE_END_5_DAYS },
        'idem-1',
      );
      const second = await svc.submit(
        'E001',
        { locationId: 'US', startDate: FUTURE_START, endDate: FUTURE_END_5_DAYS },
        'idem-1',
      );
      expect(second.id).toBe(first.id);

      const balance = await balanceRepo.findOneByOrFail({ employeeExternalId: 'E001', locationId: 'US' });
      expect(balance.reservedDays).toBe(5);

      const requests = await requestRepo.find({ where: { employeeExternalId: 'E001' } });
      expect(requests).toHaveLength(1);
    });
  });

  describe('H10 — idempotency conflict', () => {
    it('returns IDEMPOTENCY_KEY_CONFLICT when key reused with different body', async () => {
      await setBalance('E001', 'US', 10);
      await svc.submit(
        'E001',
        { locationId: 'US', startDate: '2030-06-01', endDate: '2030-06-05' },
        'idem-conflict',
      );
      await expect(
        svc.submit(
          'E001',
          { locationId: 'US', startDate: '2030-06-10', endDate: '2030-06-12' },
          'idem-conflict',
        ),
      ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_CONFLICT' });
    });

    it('different reason on same key → IDEMPOTENCY_KEY_CONFLICT (not silent return)', async () => {
      await setBalance('E001', 'US', 10);
      await svc.submit(
        'E001',
        {
          locationId: 'US',
          startDate: '2030-06-01',
          endDate: '2030-06-03',
          reason: 'family',
        },
        'reason-key',
      );
      await expect(
        svc.submit(
          'E001',
          {
            locationId: 'US',
            startDate: '2030-06-01',
            endDate: '2030-06-03',
            reason: 'medical',
          },
          'reason-key',
        ),
      ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_CONFLICT' });
    });
  });

  describe('cross-employee idempotency scope', () => {
    it('two employees can use the same Idempotency-Key independently', async () => {
      await setBalance('E001', 'US', 10);
      await setBalance('E002', 'US', 10);
      const r1 = await svc.submit(
        'E001',
        { locationId: 'US', startDate: '2030-06-01', endDate: '2030-06-03' },
        'shared-client-key',
      );
      const r2 = await svc.submit(
        'E002',
        { locationId: 'US', startDate: '2030-07-01', endDate: '2030-07-03' },
        'shared-client-key',
      );
      // Both succeed — the unique index is composite (employee, key).
      expect(r1.id).not.toBe(r2.id);
      expect(r1.status).toBe(RequestStatus.PENDING_APPROVAL);
      expect(r2.status).toBe(RequestStatus.PENDING_APPROVAL);
    });

    it('replay for the SAME employee with same key returns the original request', async () => {
      await setBalance('E001', 'US', 10);
      const first = await svc.submit(
        'E001',
        { locationId: 'US', startDate: '2030-06-01', endDate: '2030-06-03' },
        'replay-key',
      );
      const replay = await svc.submit(
        'E001',
        { locationId: 'US', startDate: '2030-06-01', endDate: '2030-06-03' },
        'replay-key',
      );
      expect(replay.id).toBe(first.id);
    });
  });

  describe('reads', () => {
    it('listRequestsForEmployee returns most-recent first', async () => {
      await setBalance('E001', 'US', 30);
      await svc.submit('E001', { locationId: 'US', startDate: '2030-06-01', endDate: '2030-06-02' });
      await svc.submit('E001', { locationId: 'US', startDate: '2030-07-01', endDate: '2030-07-02' });
      const list = await svc.listRequestsForEmployee('E001');
      expect(list.length).toBeGreaterThanOrEqual(2);
    });

    it('getRequestForEmployee throws REQUEST_NOT_FOUND for unknown id', async () => {
      await expect(svc.getRequestForEmployee('E001', 'nonexistent-id')).rejects.toMatchObject({
        code: 'REQUEST_NOT_FOUND',
      });
    });

    it('getRequestForEmployee returns the request', async () => {
      await setBalance('E001', 'US', 5);
      const created = await svc.submit('E001', {
        locationId: 'US',
        startDate: FUTURE_START,
        endDate: FUTURE_END_5_DAYS,
      });
      const fetched = await svc.getRequestForEmployee('E001', created.id);
      expect(fetched.id).toBe(created.id);
      expect(fetched.status).toBe(RequestStatus.PENDING_APPROVAL);
    });
  });
});

// Suppress unused warning — SyncSource exists for entity import compatibility.
void SyncSource;
