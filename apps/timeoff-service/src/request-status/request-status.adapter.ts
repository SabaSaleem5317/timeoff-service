import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, In, Repository } from 'typeorm';
import { RequestStatus } from '@contracts';
import { TimeOffRequestEntity } from '../persistence/entities/time-off-request.entity';
import type { RequestStatusPort } from './request-status.port';

/**
 * Adapter implementation of RequestStatusPort. Lives on the TimeOff side
 * (owns the request schema), called by HcmSync via the port symbol.
 *
 * All transitions are guarded conditional UPDATEs — they only flip the row
 * if it's in the expected source state. Defensive against stale outbox rows
 * resurrected by an admin retry against a request that has since moved on.
 */
@Injectable()
export class RequestStatusAdapter implements RequestStatusPort {
  private readonly logger = new Logger(RequestStatusAdapter.name);

  constructor(
    @InjectRepository(TimeOffRequestEntity)
    private readonly repo: Repository<TimeOffRequestEntity>,
  ) {}

  async markConfirmed(requestId: string, em?: EntityManager): Promise<void> {
    const repo = em ? em.getRepository(TimeOffRequestEntity) : this.repo;
    const result = await repo
      .createQueryBuilder()
      .update(TimeOffRequestEntity)
      .set({ status: RequestStatus.CONFIRMED })
      .where('id = :id', { id: requestId })
      // Allow only from these source states. APPROVED is the normal path;
      // DRIFT_SUSPENDED is the post-recovery path.
      .andWhere('status IN (:...allowed)', { allowed: [RequestStatus.APPROVED, RequestStatus.DRIFT_SUSPENDED] })
      .execute();
    if (!result.affected || result.affected === 0) {
      this.logger.warn(`markConfirmed no-op for request ${requestId}: not in APPROVED/DRIFT_SUSPENDED`);
    }
  }

  async markFailed(requestId: string, reason: string, em?: EntityManager): Promise<void> {
    const repo = em ? em.getRepository(TimeOffRequestEntity) : this.repo;
    const result = await repo
      .createQueryBuilder()
      .update(TimeOffRequestEntity)
      .set({ status: RequestStatus.FAILED, decisionReason: reason })
      .where('id = :id', { id: requestId })
      .andWhere('status IN (:...allowed)', { allowed: [RequestStatus.APPROVED, RequestStatus.DRIFT_SUSPENDED] })
      .execute();
    if (!result.affected || result.affected === 0) {
      this.logger.warn(`markFailed no-op for request ${requestId}: not in APPROVED/DRIFT_SUSPENDED`);
    }
  }

  async suspendForDrift(requestId: string, em?: EntityManager): Promise<void> {
    const repo = em ? em.getRepository(TimeOffRequestEntity) : this.repo;
    const result = await repo
      .createQueryBuilder()
      .update(TimeOffRequestEntity)
      .set({ status: RequestStatus.DRIFT_SUSPENDED })
      .where('id = :id', { id: requestId })
      .andWhere('status IN (:...allowed)', { allowed: [RequestStatus.CONFIRMED, RequestStatus.APPROVED] })
      .execute();
    if (!result.affected || result.affected === 0) {
      this.logger.warn(`suspendForDrift no-op for request ${requestId}: not in CONFIRMED/APPROVED`);
    }
  }
}

/** Convenience: statuses considered terminal-non-recoverable for UIs. */
export const TERMINAL_STATUSES = [
  RequestStatus.CONFIRMED,
  RequestStatus.REJECTED,
  RequestStatus.CANCELLED,
  RequestStatus.FAILED,
];

/** Statuses where a request still holds reservation. */
export const RESERVATION_HELD_STATUSES = In([
  RequestStatus.PENDING_APPROVAL,
  RequestStatus.APPROVED,
  RequestStatus.DRIFT_SUSPENDED,
]);
