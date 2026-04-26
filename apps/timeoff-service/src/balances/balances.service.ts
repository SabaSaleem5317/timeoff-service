import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, Repository } from 'typeorm';
import { BalanceEntity } from '../persistence/entities/balance.entity';
import { BusinessError } from '../common/business-error';
import { ErrorCode, SyncSource } from '@contracts';
import type { BalanceView } from './balance.dto';

export type ReserveOutcome =
  | { success: true; newReserved: number; newAvailable: number; version: number }
  | { success: false; reason: 'INSUFFICIENT' | 'FROZEN' | 'NOT_FOUND' };

/**
 * Owns the concurrency invariant (TRD §4.3):
 *   0 <= reserved_days <= accrued_days  unless frozen=1
 *
 * Atomic reservation is enforced by a single conditional UPDATE — no
 * read-modify-write, no application-level locking. The DB rejects the
 * write if the invariant would break.
 */
@Injectable()
export class BalancesService {
  private readonly logger = new Logger(BalancesService.name);

  constructor(
    @InjectRepository(BalanceEntity) private readonly repo: Repository<BalanceEntity>,
  ) {}

  /** Defensive boundary: every method that interpolates a day count into
   *  a SQL fragment passes through this. Catches any future caller that
   *  manages to leak a string or non-integer through the type system. */
  private assertSafeInteger(days: number, label: string): void {
    if (!Number.isInteger(days)) {
      throw BusinessError.badRequest(
        ErrorCode.BAD_REQUEST,
        `${label} must be an integer (got ${days})`,
      );
    }
  }

  async getOrThrow(employeeId: string, locationId: string): Promise<BalanceEntity> {
    const row = await this.repo.findOne({
      where: { employeeExternalId: employeeId, locationId },
    });
    if (!row) {
      throw BusinessError.notFound(
        ErrorCode.BALANCE_NOT_FOUND,
        `No balance for employee=${employeeId} location=${locationId}`,
      );
    }
    return row;
  }

  async findOptional(employeeId: string, locationId: string): Promise<BalanceEntity | null> {
    return this.repo.findOne({ where: { employeeExternalId: employeeId, locationId } });
  }

  async toView(row: BalanceEntity): Promise<BalanceView> {
    return this.entityToView(row);
  }

  async listForEmployee(employeeId: string): Promise<BalanceView[]> {
    const rows = await this.repo.find({ where: { employeeExternalId: employeeId } });
    return rows.map((r) => this.entityToView(r));
  }

  /**
   * Conditional UPDATE that reserves `days` if and only if the balance row:
   *  - exists
   *  - is not frozen
   *  - has at least `days` available (accrued_days - reserved_days >= days)
   *
   * Optionally constrained to a manager-supplied entityManager so callers can
   * compose this into a wider transaction. If omitted, runs in autocommit.
   */
  async reserveAtomic(
    employeeId: string,
    locationId: string,
    days: number,
    em?: EntityManager,
  ): Promise<ReserveOutcome> {
    if (days <= 0) {
      throw BusinessError.badRequest(
        ErrorCode.BAD_REQUEST,
        `Cannot reserve a non-positive number of days (got ${days})`,
      );
    }
    this.assertSafeInteger(days, 'days');

    const repo = em ? em.getRepository(BalanceEntity) : this.repo;

    // The conditional UPDATE — TRD §4.3, §7.1.
    const result = await repo
      .createQueryBuilder()
      .update(BalanceEntity)
      .set({
        reservedDays: () => `reserved_days + :days`,
        version: () => 'version + 1',
      })
      .where('employee_external_id = :emp', { emp: employeeId })
      .andWhere('location_id = :loc', { loc: locationId })
      .andWhere('frozen = 0')
      .andWhere('(accrued_days - reserved_days) >= :days', { days })
      .setParameter('days', days)
      .execute();

    if (result.affected && result.affected > 0) {
      const updated = await (em
        ? em.getRepository(BalanceEntity).findOne({ where: { employeeExternalId: employeeId, locationId } })
        : this.repo.findOne({ where: { employeeExternalId: employeeId, locationId } }));
      if (!updated) {
        // Should be impossible; the row existed and we just updated it.
        throw new Error('Balance row vanished after successful reserve');
      }
      return {
        success: true,
        newReserved: updated.reservedDays,
        newAvailable: updated.accruedDays - updated.reservedDays,
        version: updated.version,
      };
    }

    // Reservation failed — figure out why so the caller can map to the right
    // error code (INSUFFICIENT_BALANCE vs BALANCE_FROZEN vs NOT_FOUND).
    const existing = await (em
      ? em.getRepository(BalanceEntity).findOne({ where: { employeeExternalId: employeeId, locationId } })
      : this.repo.findOne({ where: { employeeExternalId: employeeId, locationId } }));
    if (!existing) {
      return { success: false, reason: 'NOT_FOUND' };
    }
    if (existing.frozen) {
      return { success: false, reason: 'FROZEN' };
    }
    return { success: false, reason: 'INSUFFICIENT' };
  }

  /**
   * Release a previously held reservation (e.g. on reject/cancel/sync-fail).
   * Conditional on `reserved_days >= days` so we never go negative.
   */
  async release(
    employeeId: string,
    locationId: string,
    days: number,
    em?: EntityManager,
  ): Promise<{ success: boolean; newReserved: number }> {
    if (days <= 0) {
      throw BusinessError.badRequest(
        ErrorCode.BAD_REQUEST,
        `Cannot release a non-positive number of days (got ${days})`,
      );
    }
    this.assertSafeInteger(days, 'days');

    const repo = em ? em.getRepository(BalanceEntity) : this.repo;
    const result = await repo
      .createQueryBuilder()
      .update(BalanceEntity)
      .set({
        reservedDays: () => `reserved_days - :days`,
        version: () => 'version + 1',
      })
      .where('employee_external_id = :emp', { emp: employeeId })
      .andWhere('location_id = :loc', { loc: locationId })
      .andWhere('reserved_days >= :days', { days })
      .setParameter('days', days)
      .execute();

    const fresh = await repo.findOne({ where: { employeeExternalId: employeeId, locationId } });
    return {
      success: !!result.affected && result.affected > 0,
      newReserved: fresh?.reservedDays ?? 0,
    };
  }

  /**
   * Confirm a sync — convert a reservation into a committed deduction.
   * This is called by the outbox worker after HCM 200s on a deduct.
   *
   * Effect: accrued_days -= days; reserved_days -= days. Both must hold,
   * otherwise the row is in a state we shouldn't silently corrupt — return
   * failure and let the caller raise drift.
   */
  async commitReservation(
    employeeId: string,
    locationId: string,
    days: number,
    em?: EntityManager,
  ): Promise<{ success: boolean }> {
    this.assertSafeInteger(days, 'days');
    const repo = em ? em.getRepository(BalanceEntity) : this.repo;
    const result = await repo
      .createQueryBuilder()
      .update(BalanceEntity)
      .set({
        accruedDays: () => `accrued_days - :days`,
        reservedDays: () => `reserved_days - :days`,
        version: () => 'version + 1',
      })
      .where('employee_external_id = :emp', { emp: employeeId })
      .andWhere('location_id = :loc', { loc: locationId })
      .andWhere('reserved_days >= :days', { days })
      .andWhere('accrued_days >= :days', { days })
      .setParameter('days', days)
      .execute();

    return { success: !!result.affected && result.affected > 0 };
  }

  async freeze(employeeId: string, locationId: string, reason: string, em?: EntityManager): Promise<void> {
    const repo = em ? em.getRepository(BalanceEntity) : this.repo;
    await repo
      .createQueryBuilder()
      .update(BalanceEntity)
      .set({ frozen: 1, frozenReason: reason, version: () => 'version + 1' })
      .where('employee_external_id = :emp', { emp: employeeId })
      .andWhere('location_id = :loc', { loc: locationId })
      .execute();
    this.logger.warn(`Froze balance ${employeeId}/${locationId}: ${reason}`);
  }

  async unfreeze(employeeId: string, locationId: string, em?: EntityManager): Promise<void> {
    const repo = em ? em.getRepository(BalanceEntity) : this.repo;
    const existing = await repo.findOne({ where: { employeeExternalId: employeeId, locationId } });
    if (!existing) {
      throw BusinessError.notFound(
        ErrorCode.BALANCE_NOT_FOUND,
        `No balance for employee=${employeeId} location=${locationId}`,
      );
    }
    if (existing.accruedDays < existing.reservedDays) {
      throw BusinessError.conflict(
        ErrorCode.CANNOT_UNFREEZE_INVARIANT_BROKEN,
        `Cannot unfreeze: accrued (${existing.accruedDays}) < reserved (${existing.reservedDays})`,
      );
    }
    await repo
      .createQueryBuilder()
      .update(BalanceEntity)
      .set({ frozen: 0, frozenReason: null, version: () => 'version + 1' })
      .where('employee_external_id = :emp', { emp: employeeId })
      .andWhere('location_id = :loc', { loc: locationId })
      .execute();
    this.logger.log(`Unfroze balance ${employeeId}/${locationId}`);
  }

  /**
   * Apply an HCM-side accrued change (used by batch sync and realtime read).
   * Returns the prior + post state so the caller can decide downstream
   * freeze/drift policy. Does NOT touch reserved_days and does NOT freeze —
   * callers in batch-sync and realtime-sync make freeze decisions based on
   * their own context (e.g., batch may need to reconcile pending-verify
   * outboxes BEFORE deciding if the final state violates the invariant).
   */
  async applySyncObservation(
    employeeId: string,
    locationId: string,
    observedAccrued: number,
    source: SyncSource,
    em?: EntityManager,
  ): Promise<{
    previousAccrued: number;
    reserved: number;
    wasFrozen: boolean;
    created: boolean;
  }> {
    const repo = em ? em.getRepository(BalanceEntity) : this.repo;
    const existing = await repo.findOne({ where: { employeeExternalId: employeeId, locationId } });

    if (!existing) {
      const created = repo.create({
        employeeExternalId: employeeId,
        locationId,
        accruedDays: observedAccrued,
        reservedDays: 0,
        version: 1,
        frozen: 0,
        frozenReason: null,
        lastHcmSyncAt: new Date(),
        lastHcmSyncSource: source,
      });
      await repo.save(created);
      return { previousAccrued: 0, reserved: 0, wasFrozen: false, created: true };
    }

    const previousAccrued = existing.accruedDays;
    const reserved = existing.reservedDays;
    const wasFrozen = existing.frozen === 1;

    await repo
      .createQueryBuilder()
      .update(BalanceEntity)
      .set({
        accruedDays: observedAccrued,
        lastHcmSyncAt: new Date(),
        lastHcmSyncSource: source,
        version: () => 'version + 1',
      })
      .where('employee_external_id = :emp', { emp: employeeId })
      .andWhere('location_id = :loc', { loc: locationId })
      .execute();

    return { previousAccrued, reserved, wasFrozen, created: false };
  }

  /**
   * Conditionally freeze the row if the invariant is violated. Idempotent:
   * does nothing if already frozen. Used by callers AFTER they've finished
   * any compensating mutations (e.g., restoring reservations on silent-200
   * recovery), so the freeze decision reflects the final state.
   */
  async freezeIfInvariantBroken(
    employeeId: string,
    locationId: string,
    reasonPrefix: string,
    em?: EntityManager,
  ): Promise<{ froze: boolean; accrued: number; reserved: number }> {
    const repo = em ? em.getRepository(BalanceEntity) : this.repo;
    const row = await repo.findOne({ where: { employeeExternalId: employeeId, locationId } });
    if (!row) {
      return { froze: false, accrued: 0, reserved: 0 };
    }
    if (row.frozen === 1) {
      return { froze: false, accrued: row.accruedDays, reserved: row.reservedDays };
    }
    if (row.accruedDays < row.reservedDays) {
      const reason = `${reasonPrefix}: accrued=${row.accruedDays} below reserved=${row.reservedDays}`;
      await this.freeze(employeeId, locationId, reason, em);
      return { froze: true, accrued: row.accruedDays, reserved: row.reservedDays };
    }
    return { froze: false, accrued: row.accruedDays, reserved: row.reservedDays };
  }

  private entityToView(row: BalanceEntity): BalanceView {
    return {
      employeeId: row.employeeExternalId,
      locationId: row.locationId,
      accruedDays: row.accruedDays,
      reservedDays: row.reservedDays,
      availableDays: row.accruedDays - row.reservedDays,
      frozen: row.frozen === 1,
      frozenReason: row.frozenReason,
      lastSyncedAt: row.lastHcmSyncAt ? row.lastHcmSyncAt.toISOString() : null,
      lastSyncSource: row.lastHcmSyncSource,
      version: row.version,
    };
  }
}
