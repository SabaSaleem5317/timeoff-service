import { INestApplication } from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { createTestApp } from '../../test-utils/create-test-app';
import { TimeOffRequestEntity } from '../persistence/entities/time-off-request.entity';
import { RequestStatusModule } from './request-status.module';
import { RequestStatusAdapter } from './request-status.adapter';
import { RequestStatus } from '@contracts';

describe('RequestStatusAdapter — guarded transitions', () => {
  let app: INestApplication;
  let adapter: RequestStatusAdapter;
  let repo: Repository<TimeOffRequestEntity>;

  beforeEach(async () => {
    process.env.SKIP_SEED = 'true';
    app = await createTestApp({ imports: [RequestStatusModule] });
    adapter = app.get(RequestStatusAdapter);
    repo = app.get<Repository<TimeOffRequestEntity>>(getRepositoryToken(TimeOffRequestEntity));
  });

  afterEach(async () => {
    await app.close();
    delete process.env.SKIP_SEED;
  });

  async function seed(status: RequestStatus): Promise<string> {
    const id = `req-${Math.random().toString(36).slice(2)}`;
    await repo.save(
      repo.create({
        id,
        employeeExternalId: 'E1',
        locationId: 'US',
        startDate: '2030-09-01',
        endDate: '2030-09-03',
        days: 3,
        status,
        idempotencyKey: null,
        managerExternalId: 'M1',
        decisionReason: null,
        decidedAt: new Date(),
        reason: null,
      }),
    );
    return id;
  }

  describe('markConfirmed', () => {
    it('flips APPROVED → CONFIRMED', async () => {
      const id = await seed(RequestStatus.APPROVED);
      await adapter.markConfirmed(id);
      const row = await repo.findOneByOrFail({ id });
      expect(row.status).toBe(RequestStatus.CONFIRMED);
    });

    it('flips DRIFT_SUSPENDED → CONFIRMED (recovery path)', async () => {
      const id = await seed(RequestStatus.DRIFT_SUSPENDED);
      await adapter.markConfirmed(id);
      expect((await repo.findOneByOrFail({ id })).status).toBe(RequestStatus.CONFIRMED);
    });

    it('is no-op when status is not APPROVED/DRIFT_SUSPENDED (defensive guard)', async () => {
      const id = await seed(RequestStatus.REJECTED);
      await adapter.markConfirmed(id);
      // status stays REJECTED — would be CONFIRMED if guard were missing
      expect((await repo.findOneByOrFail({ id })).status).toBe(RequestStatus.REJECTED);
    });

    it('is no-op for unknown id', async () => {
      await adapter.markConfirmed('nope');
      // doesn't throw, just logs
    });
  });

  describe('markFailed', () => {
    it('flips APPROVED → FAILED with reason', async () => {
      const id = await seed(RequestStatus.APPROVED);
      await adapter.markFailed(id, 'HCM rejected: invalid');
      const row = await repo.findOneByOrFail({ id });
      expect(row.status).toBe(RequestStatus.FAILED);
      expect(row.decisionReason).toBe('HCM rejected: invalid');
    });

    it('flips DRIFT_SUSPENDED → FAILED', async () => {
      const id = await seed(RequestStatus.DRIFT_SUSPENDED);
      await adapter.markFailed(id, 'exhausted retries');
      expect((await repo.findOneByOrFail({ id })).status).toBe(RequestStatus.FAILED);
    });

    it('is no-op when status is CANCELLED (terminal)', async () => {
      const id = await seed(RequestStatus.CANCELLED);
      await adapter.markFailed(id, 'whatever');
      expect((await repo.findOneByOrFail({ id })).status).toBe(RequestStatus.CANCELLED);
    });
  });

  describe('suspendForDrift', () => {
    it('flips CONFIRMED → DRIFT_SUSPENDED', async () => {
      const id = await seed(RequestStatus.CONFIRMED);
      await adapter.suspendForDrift(id);
      expect((await repo.findOneByOrFail({ id })).status).toBe(RequestStatus.DRIFT_SUSPENDED);
    });

    it('flips APPROVED → DRIFT_SUSPENDED', async () => {
      const id = await seed(RequestStatus.APPROVED);
      await adapter.suspendForDrift(id);
      expect((await repo.findOneByOrFail({ id })).status).toBe(RequestStatus.DRIFT_SUSPENDED);
    });

    it('is no-op for terminal statuses', async () => {
      const id = await seed(RequestStatus.REJECTED);
      await adapter.suspendForDrift(id);
      expect((await repo.findOneByOrFail({ id })).status).toBe(RequestStatus.REJECTED);
    });
  });
});
