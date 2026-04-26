import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import {
  DriftDetectionSource,
  DriftSeverity,
  HcmBatchPayload,
  HcmBatchSyncSummary,
  OutboxStatus,
  SyncSource,
  SyncStatus,
  SyncType,
} from '@contracts';
import { BalancesService } from '../balances/balances.service';
import { BalanceEntity } from '../persistence/entities/balance.entity';
import { OutboxEntity } from '../persistence/entities/outbox.entity';
import { SyncAuditEntity } from '../persistence/entities/sync-audit.entity';
import { OutboxService } from './outbox.service';
import { DriftDetectionService } from './drift-detection.service';
import {
  REQUEST_STATUS_PORT,
  type RequestStatusPort,
} from '../request-status/request-status.port';
import { Inject } from '@nestjs/common';

@Injectable()
export class BatchSyncService {
  private readonly logger = new Logger(BatchSyncService.name);

  constructor(
    private readonly balances: BalancesService,
    private readonly outbox: OutboxService,
    private readonly drift: DriftDetectionService,
    @InjectRepository(SyncAuditEntity) private readonly auditRepo: Repository<SyncAuditEntity>,
    @InjectDataSource() private readonly ds: DataSource,
    @Inject(REQUEST_STATUS_PORT) private readonly requestStatus: RequestStatusPort,
  ) {}

  /**
   * Apply a full-corpus batch from HCM (TRD §7.6).
   *
   * Idempotency: if an audit row with this correlationId exists in SUCCESS,
   * return its summary unchanged.
   *
   * Per-row processing each in its own transaction so a single failing row
   * doesn't block the rest.
   */
  async ingest(payload: HcmBatchPayload): Promise<HcmBatchSyncSummary> {
    const existing = await this.auditRepo.findOne({ where: { correlationId: payload.correlationId } });
    if (existing && existing.status === SyncStatus.SUCCESS) {
      this.logger.log(`Replaying audit for ${payload.correlationId}: already complete`);
      return this.auditToSummary(existing);
    }

    const audit = await this.auditRepo.save(
      this.auditRepo.create({
        syncType: SyncType.BATCH,
        correlationId: payload.correlationId,
        startedAt: new Date(),
        completedAt: null,
        recordsReceived: payload.balances.length,
        recordsCreated: 0,
        recordsUpdated: 0,
        driftsDetected: 0,
        status: SyncStatus.IN_PROGRESS,
        error: null,
      }),
    );

    let created = 0;
    let updated = 0;
    let drifts = 0;
    const failures: string[] = [];

    for (const entry of payload.balances) {
      try {
        const result = await this.applyOne(entry.employeeId, entry.locationId, entry.accruedDays);
        if (result.created) created += 1;
        else updated += 1;
        if (result.drifts > 0) drifts += result.drifts;
      } catch (err) {
        const id = `${entry.employeeId}/${entry.locationId}`;
        failures.push(id);
        this.logger.error(
          `Batch row failed ${id}: ${err instanceof Error ? err.message : err}`,
        );
      }
    }

    audit.recordsCreated = created;
    audit.recordsUpdated = updated;
    audit.driftsDetected = drifts;
    audit.completedAt = new Date();
    audit.status =
      failures.length === 0
        ? SyncStatus.SUCCESS
        : failures.length === payload.balances.length
          ? SyncStatus.FAILED
          : SyncStatus.PARTIAL;
    if (failures.length > 0) {
      audit.error = `${failures.length} row(s) failed: ${failures.slice(0, 10).join(', ')}${failures.length > 10 ? '…' : ''}`;
    }
    await this.auditRepo.save(audit);

    return this.auditToSummary(audit);
  }

  /**
   * Per-row reconciliation (TRD §7.6).
   *
   * The reconciliation is sum-aggregate over ALL outstanding pending-verify
   * outboxes for this (employee, location). Three deterministic outcomes:
   *
   *   Let pendingSum = Σ days for outboxes in SUCCEEDED_PENDING_VERIFY.
   *   Let priorAccrued = current local accrued (already decremented on commit).
   *
   *   Case A — observed == priorAccrued                  → all applied: VERIFY all
   *   Case B — observed == priorAccrued + pendingSum     → none applied (silent-200
   *                                                        on all): re-queue all
   *                                                        outboxes, restore
   *                                                        reservations, suspend
   *                                                        requests, raise CRITICAL
   *   Case C — anything else                             → partial application or
   *                                                        layered HCM-side change.
   *                                                        Raise WARN drift, leave
   *                                                        outboxes in PENDING_VERIFY
   *                                                        for manual review.
   *
   * After all mutations, freeze decision is made on the FINAL state.
   */
  async applyOne(
    employeeId: string,
    locationId: string,
    observedAccrued: number,
  ): Promise<{ created: boolean; drifts: number }> {
    return this.ds.transaction(async (em) => {
      const prior = await this.balances.findOptional(employeeId, locationId);
      const priorAccrued = prior?.accruedDays ?? 0;
      const priorReserved = prior?.reservedDays ?? 0;
      const wasNew = !prior;

      const pendingOutbox = prior
        ? await this.outbox.findPendingVerifyForBalance(employeeId, locationId)
        : [];
      const pendingSum = pendingOutbox.reduce((sum, o) => sum + o.days, 0);

      // 1. Always apply HCM observation. HCM is source of truth for accrued.
      await this.balances.applySyncObservation(
        employeeId,
        locationId,
        observedAccrued,
        SyncSource.BATCH,
        em,
      );

      let drifts = 0;

      // 2. Reconcile pending-verify outboxes (sum-aggregate).
      if (pendingOutbox.length > 0) {
        if (observedAccrued === priorAccrued) {
          // Case A: all pending deductions actually applied. Verify all.
          for (const outboxRow of pendingOutbox) {
            await this.outbox.markVerified(outboxRow.id, em);
            this.logger.log(`Outbox #${outboxRow.id} verified by batch reconciliation`);
          }
        } else if (observedAccrued === priorAccrued + pendingSum) {
          // Case B: silent-200 on ALL pending. HCM never applied any of them.
          await this.handleSilentSuccessOnAll(em, employeeId, locationId, priorAccrued, priorReserved, pendingOutbox);
          drifts += 1;
        } else {
          // Case C: partial application or HCM-side change layered on top.
          await this.drift.raise(
            {
              employeeId,
              locationId,
              source: DriftDetectionSource.OUTBOX_VERIFY,
              expectedAccrued: priorAccrued,
              observedAccrued,
              reservedAtDetection: priorReserved,
              severity: DriftSeverity.WARN,
              notes: `Reconciliation indeterminate: observed=${observedAccrued} but pending sum=${pendingSum} predicts ${priorAccrued + pendingSum} (none) or ${priorAccrued} (all). Outboxes left in PENDING_VERIFY for manual review.`,
            },
            em,
          );
          drifts += 1;
          // Deliberately DO NOT auto-mark VERIFIED — that hid silent failures
          // in the previous design. Operator inspects each outbox row.
        }
      } else if (
        !wasNew &&
        observedAccrued !== priorAccrued &&
        observedAccrued >= priorReserved
      ) {
        // 3. No pending outbox + accrued changed AND invariant still holds
        // → pure HCM-side change (anniversary / admin grant / safe correction).
        // The condition `observedAccrued >= priorReserved` excludes the
        // case where freeze will fire below — the CRITICAL drift accompanying
        // the freeze covers that scenario fully, no need to double-record.
        const severity =
          observedAccrued > priorAccrued ? DriftSeverity.INFO : DriftSeverity.WARN;
        await this.drift.raise(
          {
            employeeId,
            locationId,
            source: DriftDetectionSource.BATCH,
            expectedAccrued: priorAccrued,
            observedAccrued,
            reservedAtDetection: priorReserved,
            severity,
            notes:
              observedAccrued > priorAccrued
                ? 'HCM-side increase (likely anniversary/admin grant)'
                : 'HCM-side decrease above reserved (likely admin correction)',
          },
          em,
        );
        drifts += 1;
      }

      // 4. Freeze decision based on FINAL state. Handles:
      //    - Direct admin clawback below reserved (no outbox involved)
      //    - Silent-200 recovery where restored reservations exceed accrued
      const freezeResult = await this.balances.freezeIfInvariantBroken(
        employeeId,
        locationId,
        'HCM batch sync',
        em,
      );
      if (freezeResult.froze) {
        // Critical drift always accompanies a freeze, so the operator sees it.
        await this.drift.raise(
          {
            employeeId,
            locationId,
            source: DriftDetectionSource.BATCH,
            expectedAccrued: priorAccrued,
            observedAccrued,
            reservedAtDetection: freezeResult.reserved,
            severity: DriftSeverity.CRITICAL,
            notes: `Balance frozen: accrued=${freezeResult.accrued} below reserved=${freezeResult.reserved}`,
          },
          em,
        );
        drifts += 1;
      }

      return { created: wasNew, drifts };
    });
  }

  /**
   * Silent-200 detected on ALL pending-verify outboxes for this balance.
   * For each: re-queue (same idempotency key), suspend the request, restore
   * reservation. Then raise a single CRITICAL drift event capturing the set.
   */
  private async handleSilentSuccessOnAll(
    em: import('typeorm').EntityManager,
    employeeId: string,
    locationId: string,
    priorAccrued: number,
    priorReserved: number,
    pendingOutbox: OutboxEntity[],
  ): Promise<void> {
    const pendingSum = pendingOutbox.reduce((s, o) => s + o.days, 0);

    // Restore the aggregate reservation in one statement.
    await em
      .getRepository(BalanceEntity)
      .createQueryBuilder()
      .update(BalanceEntity)
      .set({
        reservedDays: () => `reserved_days + :pendingSum`,
        version: () => 'version + 1',
      })
      .where('employee_external_id = :emp', { emp: employeeId })
      .andWhere('location_id = :loc', { loc: locationId })
      .setParameter('pendingSum', pendingSum)
      .execute();

    // Re-queue every outbox + suspend each request via the port.
    for (const outboxRow of pendingOutbox) {
      await em.getRepository(OutboxEntity).update(
        { id: outboxRow.id },
        {
          status: OutboxStatus.PENDING,
          attempts: 0,
          nextAttemptAt: new Date(),
          lastError: 'Re-queued after silent-200 detection',
        },
      );
      await this.requestStatus.suspendForDrift(outboxRow.requestId, em);
      this.logger.warn(`Outbox #${outboxRow.id} re-queued; request ${outboxRow.requestId} suspended (silent-200)`);
    }

    // One drift event covers the set; relatedOutboxId points at the first
    // for navigation, requestIds in notes for full traceability.
    const firstOutbox = pendingOutbox[0]!;
    await this.drift.raise(
      {
        employeeId,
        locationId,
        source: DriftDetectionSource.OUTBOX_VERIFY,
        expectedAccrued: priorAccrued,
        observedAccrued: priorAccrued + pendingSum,
        reservedAtDetection: priorReserved,
        severity: DriftSeverity.CRITICAL,
        relatedOutboxId: firstOutbox.id,
        relatedRequestId: firstOutbox.requestId,
        notes: `HCM silent-200 detected on ${pendingOutbox.length} outbox row(s) totalling ${pendingSum} days. Outbox ids: [${pendingOutbox.map((o) => o.id).join(', ')}], requests: [${pendingOutbox.map((o) => o.requestId).join(', ')}]. All re-queued with same idempotency keys.`,
      },
      em,
    );
  }

  private auditToSummary(row: SyncAuditEntity): HcmBatchSyncSummary {
    return {
      syncId: row.id,
      correlationId: row.correlationId ?? '',
      recordsReceived: row.recordsReceived,
      recordsCreated: row.recordsCreated,
      recordsUpdated: row.recordsUpdated,
      driftsDetected: row.driftsDetected,
      status:
        row.status === SyncStatus.IN_PROGRESS
          ? 'PARTIAL'
          : (row.status as 'SUCCESS' | 'PARTIAL' | 'FAILED'),
    };
  }
}
