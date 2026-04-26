import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, In, LessThanOrEqual, Repository } from 'typeorm';
import { OutboxStatus } from '@contracts';
import { OutboxEntity } from '../persistence/entities/outbox.entity';
import type { EnqueueOutboxInput, OutboxPort } from './outbox.port';

@Injectable()
export class OutboxService implements OutboxPort {
  private readonly logger = new Logger(OutboxService.name);

  constructor(@InjectRepository(OutboxEntity) private readonly repo: Repository<OutboxEntity>) {}

  async enqueue(
    input: EnqueueOutboxInput,
    em?: EntityManager,
  ): Promise<{ id: number; idempotencyKey: string }> {
    const repo = em ? em.getRepository(OutboxEntity) : this.repo;
    const idempotencyKey = input.idempotencyKey ?? input.requestId;
    const row = repo.create({
      operationType: input.operationType,
      requestId: input.requestId,
      employeeExternalId: input.employeeId,
      locationId: input.locationId,
      days: input.days,
      idempotencyKey,
      status: OutboxStatus.PENDING,
      attempts: 0,
      nextAttemptAt: new Date(),
      lastError: null,
      hcmResponse: null,
    });
    const saved = await repo.save(row);
    this.logger.log(`Enqueued outbox #${saved.id} (key=${idempotencyKey}) for request ${input.requestId}`);
    return { id: saved.id, idempotencyKey };
  }

  /**
   * Pick up to `limit` rows that are due for processing. Includes both PENDING
   * (never tried) and FAILED_RETRYABLE (backoff elapsed). Order by created_at
   * ASC so we process oldest-first (FIFO under contention).
   */
  async selectDue(limit: number, now: Date = new Date()): Promise<OutboxEntity[]> {
    return this.repo.find({
      where: {
        status: In([OutboxStatus.PENDING, OutboxStatus.FAILED_RETRYABLE]),
        nextAttemptAt: LessThanOrEqual(now),
      },
      order: { createdAt: 'ASC' },
      take: limit,
    });
  }

  /**
   * Conditionally claim a row: set IN_FLIGHT, increment attempts. The WHERE
   * clause guards against double-pickup if (hypothetically) two workers ran.
   * Returns true if we successfully claimed.
   */
  async claim(id: number, expectedStatus: OutboxStatus): Promise<boolean> {
    const result = await this.repo
      .createQueryBuilder()
      .update(OutboxEntity)
      .set({
        status: OutboxStatus.IN_FLIGHT,
        attempts: () => 'attempts + 1',
      })
      .where('id = :id', { id })
      .andWhere('status = :expected', { expected: expectedStatus })
      .execute();
    return !!result.affected && result.affected > 0;
  }

  async markSucceededPendingVerify(
    id: number,
    response: unknown,
    em?: EntityManager,
  ): Promise<void> {
    const repo = em ? em.getRepository(OutboxEntity) : this.repo;
    await repo.update(id, {
      status: OutboxStatus.SUCCEEDED_PENDING_VERIFY,
      hcmResponse: JSON.stringify(response).slice(0, 4000),
      lastError: null,
    });
  }

  async markVerified(id: number, em?: EntityManager): Promise<void> {
    const repo = em ? em.getRepository(OutboxEntity) : this.repo;
    await repo.update(id, { status: OutboxStatus.VERIFIED });
  }

  async markRetryable(id: number, error: string, nextAttemptAt: Date, em?: EntityManager): Promise<void> {
    const repo = em ? em.getRepository(OutboxEntity) : this.repo;
    await repo.update(id, {
      status: OutboxStatus.FAILED_RETRYABLE,
      lastError: error.slice(0, 1000),
      nextAttemptAt,
    });
  }

  async markPermanent(id: number, error: string, em?: EntityManager): Promise<void> {
    const repo = em ? em.getRepository(OutboxEntity) : this.repo;
    await repo.update(id, {
      status: OutboxStatus.FAILED_PERMANENT,
      lastError: error.slice(0, 1000),
    });
  }

  /**
   * Startup recovery (called by OutboxWorker.onModuleInit).
   * Any IN_FLIGHT row whose `updated_at` is older than `ageMs` is reset to
   * PENDING. Without this, a process crash between claim() and the HCM
   * response strands the row forever — selectDue only matches PENDING /
   * FAILED_RETRYABLE.
   *
   * Returns the number of rows reaped.
   */
  async reapStaleInFlight(ageMs: number): Promise<number> {
    const threshold = new Date(Date.now() - ageMs);
    const result = await this.repo
      .createQueryBuilder()
      .update(OutboxEntity)
      .set({
        status: OutboxStatus.PENDING,
        nextAttemptAt: new Date(),
        lastError: 'Reaped from stale IN_FLIGHT on worker startup',
      })
      .where('status = :status', { status: OutboxStatus.IN_FLIGHT })
      .andWhere('updated_at < :threshold', { threshold })
      .execute();
    return result.affected ?? 0;
  }

  /** Reset a row back to PENDING for immediate retry. Used by the admin endpoint
   *  and by the worker's commit-failure recovery path. Optionally preserve an
   *  explanatory error string in `lastError` so operators see WHY it was reset. */
  async forceRetry(id: number, lastError: string | null = null): Promise<{ found: boolean }> {
    const result = await this.repo.update(id, {
      status: OutboxStatus.PENDING,
      nextAttemptAt: new Date(),
      lastError,
    });
    return { found: !!result.affected && result.affected > 0 };
  }

  /** Find an outstanding (pending-verify) outbox row for a balance — used by drift. */
  async findPendingVerifyForBalance(
    employeeId: string,
    locationId: string,
  ): Promise<OutboxEntity[]> {
    return this.repo.find({
      where: {
        employeeExternalId: employeeId,
        locationId,
        status: OutboxStatus.SUCCEEDED_PENDING_VERIFY,
      },
    });
  }

  async findById(id: number): Promise<OutboxEntity | null> {
    return this.repo.findOneBy({ id });
  }

  async listByStatus(statuses: OutboxStatus[]): Promise<OutboxEntity[]> {
    return this.repo.find({
      where: { status: In(statuses) },
      order: { createdAt: 'DESC' },
    });
  }
}
