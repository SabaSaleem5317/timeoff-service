import { INestApplication } from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { createTestApp } from '../../test-utils/create-test-app';
import { BalanceEntity } from '../persistence/entities/balance.entity';
import { OutboxEntity } from '../persistence/entities/outbox.entity';
import { TimeOffRequestEntity } from '../persistence/entities/time-off-request.entity';
import { EmployeesModule } from '../employees/employees.module';
import { BalancesModule } from '../balances/balances.module';
import { TimeOffModule } from './time-off.module';
import { TimeOffService } from './time-off.service';
import { SeedService } from '../employees/seed.service';
import { OutboxService } from '../hcm-sync/outbox.service';
import { OutboxStatus, RequestStatus } from '@contracts';

const FUTURE_START = '2030-08-01';
const FUTURE_END = '2030-08-03';

describe('TimeOffService — manager approve / reject + employee cancel', () => {
  let app: INestApplication;
  let svc: TimeOffService;
  let balanceRepo: Repository<BalanceEntity>;
  let outboxRepo: Repository<OutboxEntity>;

  beforeEach(async () => {
    process.env.SKIP_SEED = 'true';
    app = await createTestApp({ imports: [EmployeesModule, BalancesModule, TimeOffModule] });
    svc = app.get(TimeOffService);
    balanceRepo = app.get<Repository<BalanceEntity>>(getRepositoryToken(BalanceEntity));
    outboxRepo = app.get<Repository<OutboxEntity>>(getRepositoryToken(OutboxEntity));

    const seed = app.get(SeedService);
    await seed.run();

    await balanceRepo.update(
      { employeeExternalId: 'E001', locationId: 'US' },
      { accruedDays: 20, reservedDays: 0 },
    );
  });

  afterEach(async () => {
    await app.close();
    delete process.env.SKIP_SEED;
  });

  async function submit(): Promise<string> {
    const r = await svc.submit('E001', {
      locationId: 'US',
      startDate: FUTURE_START,
      endDate: FUTURE_END,
    });
    return r.id;
  }

  // -------- Approve --------

  describe('approve transaction atomicity (D4)', () => {
    it('if outbox enqueue throws, request stays PENDING_APPROVAL and reservation is preserved', async () => {
      const id = await submit();

      // Inject a failure on outbox enqueue. The approve flow runs:
      //   txn { update request → APPROVED; outbox.enqueue() }
      // If enqueue throws, the entire transaction must roll back — request
      // stays PENDING_APPROVAL, no outbox row, reservation unchanged.
      const outboxService = app.get(OutboxService);
      const original = outboxService.enqueue.bind(outboxService);
      outboxService.enqueue = jest
        .fn()
        .mockRejectedValueOnce(new Error('induced enqueue failure'));

      await expect(svc.approve(id, 'M001')).rejects.toThrow('induced enqueue failure');

      const requestRepo = app.get<Repository<TimeOffRequestEntity>>(
        getRepositoryToken(TimeOffRequestEntity),
      );
      const req = await requestRepo.findOneByOrFail({ id });
      expect(req.status).toBe(RequestStatus.PENDING_APPROVAL);
      expect(req.managerExternalId).toBeNull();
      expect(req.decidedAt).toBeNull();

      const balance = await balanceRepo.findOneByOrFail({
        employeeExternalId: 'E001',
        locationId: 'US',
      });
      expect(balance.reservedDays).toBe(3); // reservation preserved

      const obs = await outboxRepo.find({ where: { requestId: id } });
      expect(obs).toHaveLength(0);

      // Restore for any later test in the suite
      outboxService.enqueue = original;
    });
  });

  describe('approve (B7)', () => {
    it('moves request to APPROVED, preserves the reservation, enqueues outbox row', async () => {
      const id = await submit();
      const result = await svc.approve(id, 'M001');
      expect(result.status).toBe(RequestStatus.APPROVED);
      expect(result.managerId).toBe('M001');
      expect(result.decidedAt).not.toBeNull();

      const balance = await balanceRepo.findOneByOrFail({ employeeExternalId: 'E001', locationId: 'US' });
      expect(balance.reservedDays).toBe(3);

      const outbox = await outboxRepo.find({ where: { requestId: id } });
      expect(outbox).toHaveLength(1);
      expect(outbox[0]!.status).toBe(OutboxStatus.PENDING);
      expect(outbox[0]!.idempotencyKey).toBe(id);
      expect(outbox[0]!.days).toBe(3);
    });
  });

  describe('A1 — non-manager cannot approve', () => {
    it('rejects with NOT_AUTHORIZED_MANAGER', async () => {
      const id = await submit();
      await expect(svc.approve(id, 'M002')).rejects.toMatchObject({ code: 'NOT_AUTHORIZED_MANAGER' });
      const outbox = await outboxRepo.find({ where: { requestId: id } });
      expect(outbox).toHaveLength(0);
    });
  });

  describe('A2 — cannot approve already-approved request', () => {
    it('first call OK, second call returns INVALID_STATUS_TRANSITION', async () => {
      const id = await submit();
      await svc.approve(id, 'M001');
      await expect(svc.approve(id, 'M001')).rejects.toMatchObject({
        code: 'INVALID_STATUS_TRANSITION',
      });
    });
  });

  describe('A2 — cannot approve a missing request', () => {
    it('returns REQUEST_NOT_FOUND', async () => {
      await expect(svc.approve('does-not-exist', 'M001')).rejects.toMatchObject({
        code: 'REQUEST_NOT_FOUND',
      });
    });
  });

  describe('S10 — cannot approve when balance is frozen', () => {
    it('returns BALANCE_FROZEN; outbox is NOT enqueued', async () => {
      const id = await submit();
      await balanceRepo.update(
        { employeeExternalId: 'E001', locationId: 'US' },
        { frozen: 1, frozenReason: 'CRITICAL drift' },
      );
      await expect(svc.approve(id, 'M001')).rejects.toMatchObject({ code: 'BALANCE_FROZEN' });

      const outbox = await outboxRepo.find({ where: { requestId: id } });
      expect(outbox).toHaveLength(0);
    });
  });

  // -------- Reject --------

  describe('reject (B5)', () => {
    it('moves to REJECTED and releases the reservation; no outbox', async () => {
      const id = await submit();
      const result = await svc.reject(id, 'M001', 'Team capacity');
      expect(result.status).toBe(RequestStatus.REJECTED);
      expect(result.decisionReason).toBe('Team capacity');

      const balance = await balanceRepo.findOneByOrFail({ employeeExternalId: 'E001', locationId: 'US' });
      expect(balance.reservedDays).toBe(0);

      const outbox = await outboxRepo.find({ where: { requestId: id } });
      expect(outbox).toHaveLength(0);
    });
  });

  describe('A3 — cannot reject already-decided request', () => {
    it('reject after approve → INVALID_STATUS_TRANSITION', async () => {
      const id = await submit();
      await svc.approve(id, 'M001');
      await expect(svc.reject(id, 'M001', 'oops')).rejects.toMatchObject({
        code: 'INVALID_STATUS_TRANSITION',
      });
    });
  });

  describe('A1 — non-manager cannot reject', () => {
    it('returns NOT_AUTHORIZED_MANAGER', async () => {
      const id = await submit();
      await expect(svc.reject(id, 'M002', 'no')).rejects.toMatchObject({
        code: 'NOT_AUTHORIZED_MANAGER',
      });
      const balance = await balanceRepo.findOneByOrFail({ employeeExternalId: 'E001', locationId: 'US' });
      expect(balance.reservedDays).toBe(3); // reservation preserved
    });
  });

  // -------- Cancel --------

  describe('cancel (B6)', () => {
    it('cancels a PENDING_APPROVAL request and releases the reservation', async () => {
      const id = await submit();
      const result = await svc.cancelByEmployee('E001', id);
      expect(result.status).toBe(RequestStatus.CANCELLED);
      const balance = await balanceRepo.findOneByOrFail({ employeeExternalId: 'E001', locationId: 'US' });
      expect(balance.reservedDays).toBe(0);
    });
  });

  describe('A4 — cannot cancel after approval', () => {
    it('cancel after approve → INVALID_STATUS_TRANSITION', async () => {
      const id = await submit();
      await svc.approve(id, 'M001');
      await expect(svc.cancelByEmployee('E001', id)).rejects.toMatchObject({
        code: 'INVALID_STATUS_TRANSITION',
      });
    });
  });

  describe('cancel — wrong employee', () => {
    it('returns REQUEST_NOT_FOUND when another employee tries to cancel', async () => {
      const id = await submit();
      await expect(svc.cancelByEmployee('E002', id)).rejects.toMatchObject({
        code: 'REQUEST_NOT_FOUND',
      });
    });
  });

  // -------- Manager queue --------

  describe('listPendingForManager', () => {
    it('returns only requests for employees managed by the caller', async () => {
      // E001 → M001, E002 → M001, E003 → M002
      // Make sure M002 doesn't see E001/E002 requests.
      await balanceRepo.update(
        { employeeExternalId: 'E002', locationId: 'US' },
        { accruedDays: 20, reservedDays: 0 },
      );
      await balanceRepo.update(
        { employeeExternalId: 'E003', locationId: 'UK' },
        { accruedDays: 20, reservedDays: 0 },
      );

      await svc.submit('E001', { locationId: 'US', startDate: '2030-08-01', endDate: '2030-08-03' });
      await svc.submit('E002', { locationId: 'US', startDate: '2030-09-01', endDate: '2030-09-03' });
      await svc.submit('E003', { locationId: 'UK', startDate: '2030-10-01', endDate: '2030-10-03' });

      const m001Queue = await svc.listPendingForManager('M001');
      const m002Queue = await svc.listPendingForManager('M002');

      expect(m001Queue.map((r) => r.employeeId).sort()).toEqual(['E001', 'E002']);
      expect(m002Queue.map((r) => r.employeeId)).toEqual(['E003']);
    });
  });
});
