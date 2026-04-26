import { Inject, Injectable, Logger } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, In, Repository } from 'typeorm';
import { v4 as uuid } from 'uuid';
import { ErrorCode, OutboxOperationType, RequestStatus } from '@contracts';
import { BalancesService } from '../balances/balances.service';
import { EmployeesService } from '../employees/employees.service';
import { BusinessError } from '../common/business-error';
import { TimeOffRequestEntity } from '../persistence/entities/time-off-request.entity';
import { calendarDaysInclusive, isInThePast, rangesOverlap, toDateOnly } from './date-utils';
import { SubmitTimeOffRequestDto } from './dto/submit-request.dto';
import type { SubmitResponse, TimeOffRequestView } from './dto/time-off-response.dto';
import { OUTBOX_PORT, type OutboxPort } from '../hcm-sync/outbox.port';

export const MAX_REQUEST_DAYS = 60;

/** Statuses that count as "live" for overlap and cancellation checks. */
const NON_TERMINAL_STATUSES = [
  RequestStatus.PENDING_APPROVAL,
  RequestStatus.APPROVED,
  RequestStatus.CONFIRMED,
  RequestStatus.DRIFT_SUSPENDED,
];

@Injectable()
export class TimeOffService {
  private readonly logger = new Logger(TimeOffService.name);

  constructor(
    @InjectRepository(TimeOffRequestEntity)
    private readonly requests: Repository<TimeOffRequestEntity>,
    @InjectDataSource() private readonly ds: DataSource,
    @Inject(BalancesService) private readonly balances: BalancesService,
    @Inject(EmployeesService) private readonly employees: EmployeesService,
    @Inject(OUTBOX_PORT) private readonly outbox: OutboxPort,
  ) {}

  // -------- Submission --------

  async submit(
    employeeId: string,
    dto: SubmitTimeOffRequestDto,
    idempotencyKey?: string,
  ): Promise<SubmitResponse> {
    await this.employees.getOrThrow(employeeId);

    // Idempotency lookup BEFORE any state change. If a row exists for this
    // key+employee, return its current state (TRD §6.1).
    if (idempotencyKey) {
      const existing = await this.requests.findOne({
        where: { idempotencyKey, employeeExternalId: employeeId },
      });
      if (existing) {
        if (this.bodyMatches(existing, dto)) {
          const balance = await this.balances.getOrThrow(existing.employeeExternalId, existing.locationId);
          return {
            id: existing.id,
            status: existing.status,
            days: existing.days,
            availableDaysAfter: balance.accruedDays - balance.reservedDays,
          };
        }
        throw BusinessError.conflict(
          ErrorCode.IDEMPOTENCY_KEY_CONFLICT,
          `Idempotency-Key '${idempotencyKey}' was already used for a different request body`,
        );
      }
    }

    this.validateDates(dto.startDate, dto.endDate);
    const days = calendarDaysInclusive(dto.startDate, dto.endDate);
    if (days > MAX_REQUEST_DAYS) {
      throw BusinessError.unprocessable(
        ErrorCode.REQUEST_TOO_LONG,
        `Request length ${days} exceeds max ${MAX_REQUEST_DAYS} days`,
        { days, max: MAX_REQUEST_DAYS },
      );
    }

    // Atomic reservation + overlap check + request insert in one transaction.
    // Overlap is now inside the transaction (architect MAJOR / dev MAJOR):
    // SQLite serialises writes, so no two simultaneous submissions can both
    // pass the overlap check and both insert.
    const id = uuid();
    return this.ds.transaction(async (em) => {
      await this.assertNoOverlap(employeeId, dto.locationId, dto.startDate, dto.endDate, em);

      const reserve = await this.balances.reserveAtomic(employeeId, dto.locationId, days, em);
      if (!reserve.success) {
        switch (reserve.reason) {
          case 'NOT_FOUND':
            throw BusinessError.notFound(
              ErrorCode.BALANCE_NOT_FOUND,
              `No balance for employee=${employeeId} location=${dto.locationId}`,
            );
          case 'FROZEN':
            throw BusinessError.conflict(
              ErrorCode.BALANCE_FROZEN,
              `Balance for employee=${employeeId} location=${dto.locationId} is frozen pending drift resolution`,
            );
          case 'INSUFFICIENT':
          default: {
            const current = await this.balances.findOptional(employeeId, dto.locationId);
            throw BusinessError.conflict(
              ErrorCode.INSUFFICIENT_BALANCE,
              `Insufficient balance: requested ${days} days, available ${current ? current.accruedDays - current.reservedDays : 0}`,
              {
                requested: days,
                available: current ? current.accruedDays - current.reservedDays : 0,
              },
            );
          }
        }
      }

      const requestRow = em.getRepository(TimeOffRequestEntity).create({
        id,
        employeeExternalId: employeeId,
        locationId: dto.locationId,
        startDate: toDateOnly(dto.startDate),
        endDate: toDateOnly(dto.endDate),
        days,
        status: RequestStatus.PENDING_APPROVAL,
        idempotencyKey: idempotencyKey ?? null,
        managerExternalId: null,
        decisionReason: null,
        decidedAt: null,
        reason: dto.reason ?? null,
      });
      await em.getRepository(TimeOffRequestEntity).save(requestRow);

      this.logger.log(`Submitted request ${id} for ${employeeId} (${days}d)`);
      return {
        id,
        status: RequestStatus.PENDING_APPROVAL,
        days,
        availableDaysAfter: reserve.newAvailable,
      };
    });
  }

  // -------- Manager flows --------

  async approve(
    requestId: string,
    managerId: string,
  ): Promise<TimeOffRequestView> {
    const existing = await this.requests.findOne({ where: { id: requestId } });
    if (!existing) {
      throw BusinessError.notFound(ErrorCode.REQUEST_NOT_FOUND, `Request ${requestId} not found`);
    }
    if (existing.status !== RequestStatus.PENDING_APPROVAL) {
      throw BusinessError.conflict(
        ErrorCode.INVALID_STATUS_TRANSITION,
        `Cannot approve request in status ${existing.status}`,
        { currentStatus: existing.status, requiredStatus: RequestStatus.PENDING_APPROVAL },
      );
    }
    await this.employees.assertManagerOf(managerId, existing.employeeExternalId);

    // Re-check balance: a drift event may have frozen it between submission
    // and approval (TRD §7.2 step 4 / S10).
    const balance = await this.balances.getOrThrow(existing.employeeExternalId, existing.locationId);
    if (balance.frozen) {
      throw BusinessError.conflict(
        ErrorCode.BALANCE_FROZEN,
        `Balance for ${existing.employeeExternalId}/${existing.locationId} is frozen — cannot approve`,
      );
    }

    return this.ds.transaction(async (em) => {
      const txnRepo = em.getRepository(TimeOffRequestEntity);
      const updateResult = await txnRepo
        .createQueryBuilder()
        .update(TimeOffRequestEntity)
        .set({
          status: RequestStatus.APPROVED,
          managerExternalId: managerId,
          decidedAt: new Date(),
        })
        .where('id = :id', { id: requestId })
        .andWhere('status = :prev', { prev: RequestStatus.PENDING_APPROVAL })
        .execute();

      if (!updateResult.affected || updateResult.affected === 0) {
        // Lost the race to another approver. Surface as state-machine error.
        throw BusinessError.conflict(
          ErrorCode.INVALID_STATUS_TRANSITION,
          `Request ${requestId} was already moved out of PENDING_APPROVAL`,
        );
      }

      await this.outbox.enqueue(
        {
          operationType: OutboxOperationType.HCM_DEDUCT,
          requestId: existing.id,
          employeeId: existing.employeeExternalId,
          locationId: existing.locationId,
          days: existing.days,
        },
        em,
      );

      const fresh = await txnRepo.findOneByOrFail({ id: requestId });
      this.logger.log(`Approved request ${requestId} by ${managerId}; outbox enqueued`);
      return this.entityToView(fresh);
    });
  }

  async reject(
    requestId: string,
    managerId: string,
    reason: string,
  ): Promise<TimeOffRequestView> {
    const existing = await this.requests.findOne({ where: { id: requestId } });
    if (!existing) {
      throw BusinessError.notFound(ErrorCode.REQUEST_NOT_FOUND, `Request ${requestId} not found`);
    }
    if (existing.status !== RequestStatus.PENDING_APPROVAL) {
      throw BusinessError.conflict(
        ErrorCode.INVALID_STATUS_TRANSITION,
        `Cannot reject request in status ${existing.status}`,
        { currentStatus: existing.status },
      );
    }
    await this.employees.assertManagerOf(managerId, existing.employeeExternalId);

    return this.ds.transaction(async (em) => {
      const txnRepo = em.getRepository(TimeOffRequestEntity);
      const updateResult = await txnRepo
        .createQueryBuilder()
        .update(TimeOffRequestEntity)
        .set({
          status: RequestStatus.REJECTED,
          managerExternalId: managerId,
          decisionReason: reason,
          decidedAt: new Date(),
        })
        .where('id = :id', { id: requestId })
        .andWhere('status = :prev', { prev: RequestStatus.PENDING_APPROVAL })
        .execute();

      if (!updateResult.affected || updateResult.affected === 0) {
        throw BusinessError.conflict(
          ErrorCode.INVALID_STATUS_TRANSITION,
          `Request ${requestId} was already moved out of PENDING_APPROVAL`,
        );
      }

      const release = await this.balances.release(
        existing.employeeExternalId,
        existing.locationId,
        existing.days,
        em,
      );
      if (!release.success) {
        // Should never happen — reservation was created with this request.
        throw new Error(`Failed to release reservation for rejected request ${requestId}`);
      }

      const fresh = await txnRepo.findOneByOrFail({ id: requestId });
      this.logger.log(`Rejected request ${requestId} by ${managerId}: ${reason}`);
      return this.entityToView(fresh);
    });
  }

  // -------- Employee cancel --------

  async cancelByEmployee(
    employeeId: string,
    requestId: string,
  ): Promise<TimeOffRequestView> {
    const existing = await this.requests.findOne({
      where: { id: requestId, employeeExternalId: employeeId },
    });
    if (!existing) {
      throw BusinessError.notFound(ErrorCode.REQUEST_NOT_FOUND, `Request ${requestId} not found`);
    }
    if (existing.status !== RequestStatus.PENDING_APPROVAL) {
      // Cancellation post-approval is out of scope for this iteration
      // (TRD §9.6). Surface as state-machine error.
      throw BusinessError.conflict(
        ErrorCode.INVALID_STATUS_TRANSITION,
        `Can only cancel a request that is PENDING_APPROVAL (current: ${existing.status})`,
        { currentStatus: existing.status },
      );
    }

    return this.ds.transaction(async (em) => {
      const txnRepo = em.getRepository(TimeOffRequestEntity);
      const updateResult = await txnRepo
        .createQueryBuilder()
        .update(TimeOffRequestEntity)
        .set({
          status: RequestStatus.CANCELLED,
          decidedAt: new Date(),
          decisionReason: 'Cancelled by employee',
        })
        .where('id = :id', { id: requestId })
        .andWhere('status = :prev', { prev: RequestStatus.PENDING_APPROVAL })
        .execute();

      if (!updateResult.affected || updateResult.affected === 0) {
        throw BusinessError.conflict(
          ErrorCode.INVALID_STATUS_TRANSITION,
          `Request ${requestId} was already moved out of PENDING_APPROVAL`,
        );
      }

      const release = await this.balances.release(
        existing.employeeExternalId,
        existing.locationId,
        existing.days,
        em,
      );
      if (!release.success) {
        throw new Error(`Failed to release reservation for cancelled request ${requestId}`);
      }

      const fresh = await txnRepo.findOneByOrFail({ id: requestId });
      return this.entityToView(fresh);
    });
  }

  // -------- Manager queue --------

  /**
   * Single SQL query: join requests with employees on the manager
   * relationship. O(N) instead of the previous O(N·M) try/catch-as-control-
   * flow approach (architect/dev MAJOR).
   */
  async listPendingForManager(managerId: string): Promise<TimeOffRequestView[]> {
    const rows = await this.requests
      .createQueryBuilder('r')
      .innerJoin(
        'employees',
        'e',
        'e.external_id = r.employee_external_id',
      )
      .where('r.status = :status', { status: RequestStatus.PENDING_APPROVAL })
      .andWhere('e.manager_external_id = :mgr', { mgr: managerId })
      .orderBy('r.created_at', 'ASC')
      .getMany();
    return rows.map((r) => this.entityToView(r));
  }

  // -------- Read --------

  async getRequestForEmployee(employeeId: string, requestId: string): Promise<TimeOffRequestView> {
    const row = await this.requests.findOne({ where: { id: requestId, employeeExternalId: employeeId } });
    if (!row) {
      throw BusinessError.notFound(ErrorCode.REQUEST_NOT_FOUND, `Request ${requestId} not found`);
    }
    return this.entityToView(row);
  }

  async listRequestsForEmployee(employeeId: string): Promise<TimeOffRequestView[]> {
    const rows = await this.requests.find({
      where: { employeeExternalId: employeeId },
      order: { createdAt: 'DESC' },
    });
    return rows.map((r) => this.entityToView(r));
  }

  // -------- Helpers --------

  private validateDates(startIso: string, endIso: string): void {
    let start: string;
    let end: string;
    try {
      start = toDateOnly(startIso);
      end = toDateOnly(endIso);
    } catch {
      throw BusinessError.badRequest(
        ErrorCode.INVALID_DATE_RANGE,
        `Invalid date(s): startDate=${startIso}, endDate=${endIso}`,
      );
    }
    if (end < start) {
      throw BusinessError.badRequest(
        ErrorCode.INVALID_DATE_RANGE,
        `endDate (${end}) is before startDate (${start})`,
      );
    }
    if (isInThePast(start)) {
      throw BusinessError.badRequest(
        ErrorCode.INVALID_DATE_RANGE,
        `startDate (${start}) is in the past`,
      );
    }
  }

  private async assertNoOverlap(
    employeeId: string,
    locationId: string,
    startDate: string,
    endDate: string,
    em?: EntityManager,
  ): Promise<void> {
    const repo = em ? em.getRepository(TimeOffRequestEntity) : this.requests;
    const candidates = await repo.find({
      where: {
        employeeExternalId: employeeId,
        locationId,
        status: In(NON_TERMINAL_STATUSES),
      },
    });
    const conflict = candidates.find((c) => rangesOverlap(c.startDate, c.endDate, startDate, endDate));
    if (conflict) {
      throw BusinessError.conflict(
        ErrorCode.OVERLAPPING_REQUEST,
        `Request overlaps existing request ${conflict.id} (${conflict.startDate} → ${conflict.endDate})`,
        { conflictRequestId: conflict.id },
      );
    }
  }

  /**
   * Two requests are considered the "same" for idempotency purposes if they
   * have identical location, dates, AND reason. Different reason = different
   * request → 409. (Senior dev MAJOR: previously omitted reason and
   * silently returned the original record.)
   */
  private bodyMatches(existing: TimeOffRequestEntity, dto: SubmitTimeOffRequestDto): boolean {
    const sameReason =
      (existing.reason ?? null) === (dto.reason ?? null);
    return (
      existing.locationId === dto.locationId &&
      existing.startDate === toDateOnly(dto.startDate) &&
      existing.endDate === toDateOnly(dto.endDate) &&
      sameReason
    );
  }

  private entityToView(row: TimeOffRequestEntity): TimeOffRequestView {
    return {
      id: row.id,
      employeeId: row.employeeExternalId,
      locationId: row.locationId,
      startDate: row.startDate,
      endDate: row.endDate,
      days: row.days,
      status: row.status,
      managerId: row.managerExternalId,
      decisionReason: row.decisionReason,
      decidedAt: row.decidedAt ? row.decidedAt.toISOString() : null,
      reason: row.reason,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }
}
