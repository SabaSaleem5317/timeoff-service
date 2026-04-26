import { Inject, Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { DriftDetectionSource, DriftSeverity } from '@contracts';
import { BalancesService } from '../balances/balances.service';
import { OutboxEntity } from '../persistence/entities/outbox.entity';
import { HcmClient } from './hcm.client';
import { OutboxService } from './outbox.service';
import { DriftDetectionService } from './drift-detection.service';
import { computeBackoffMs } from './backoff';
import {
  REQUEST_STATUS_PORT,
  type RequestStatusPort,
} from '../request-status/request-status.port';

export const WORKER_AUTO_INTERVAL = 'WORKER_AUTO_INTERVAL';
export const OUTBOX_MAX_ATTEMPTS = 'OUTBOX_MAX_ATTEMPTS';
export const IN_FLIGHT_REAPER_AGE_MS = 'IN_FLIGHT_REAPER_AGE_MS';

const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_IN_FLIGHT_REAPER_AGE_MS = 60_000;

/**
 * Drains the outbox. In production a Nest @Interval fires `tick()` every N ms.
 * In tests, set OUTBOX_WORKER_AUTO=false and call `tick()` manually for
 * deterministic ordering.
 *
 * On startup, sweeps any IN_FLIGHT rows older than the reaper threshold back
 * to PENDING — recovers state after a process crash mid-flight.
 *
 * `tick()` is guarded by an in-process mutex so a slow tick doesn't overlap
 * with the next scheduled tick (single-instance enforcement at the process
 * boundary).
 */
@Injectable()
export class OutboxWorker implements OnModuleInit {
  private readonly logger = new Logger(OutboxWorker.name);
  private readonly autoInterval: boolean;
  private readonly maxAttempts: number;
  private readonly inFlightReaperAgeMs: number;
  private tickInProgress = false;

  constructor(
    private readonly outbox: OutboxService,
    private readonly hcm: HcmClient,
    private readonly balances: BalancesService,
    private readonly drift: DriftDetectionService,
    @InjectDataSource() private readonly ds: DataSource,
    @Inject(REQUEST_STATUS_PORT) private readonly requestStatus: RequestStatusPort,
    @Optional() @Inject(WORKER_AUTO_INTERVAL) autoInterval?: boolean,
    @Optional() @Inject(OUTBOX_MAX_ATTEMPTS) maxAttempts?: number,
    @Optional() @Inject(IN_FLIGHT_REAPER_AGE_MS) reaperAgeMs?: number,
  ) {
    this.autoInterval = autoInterval ?? process.env.OUTBOX_WORKER_AUTO !== 'false';
    this.maxAttempts =
      maxAttempts ?? parseInt(process.env.OUTBOX_MAX_ATTEMPTS ?? `${DEFAULT_MAX_ATTEMPTS}`, 10);
    this.inFlightReaperAgeMs =
      reaperAgeMs ??
      parseInt(process.env.IN_FLIGHT_REAPER_AGE_MS ?? `${DEFAULT_IN_FLIGHT_REAPER_AGE_MS}`, 10);
  }

  /** Startup recovery: any IN_FLIGHT row older than threshold is reset to
   *  PENDING. Otherwise a process crash between claim() and the HCM response
   *  would strand the row forever (selectDue doesn't match IN_FLIGHT). */
  async onModuleInit(): Promise<void> {
    const reaped = await this.outbox.reapStaleInFlight(this.inFlightReaperAgeMs);
    if (reaped > 0) {
      this.logger.warn(`Reaped ${reaped} stale IN_FLIGHT outbox row(s) on startup`);
    }
  }

  @Interval(2000)
  async scheduledTick(): Promise<void> {
    if (!this.autoInterval) return;
    if (this.tickInProgress) return; // mutex: previous tick still running
    await this.tick().catch((err) => this.logger.error(`Worker tick failed: ${err}`));
  }

  /** Process up to `limit` outbox rows. Each row in its own transaction.
   *  Returns counts by terminal state for assertions. */
  async tick(limit: number = 10): Promise<{ processed: number; succeeded: number; retried: number; permanent: number }> {
    if (this.tickInProgress) {
      this.logger.warn('tick called while another tick in progress; skipping');
      return { processed: 0, succeeded: 0, retried: 0, permanent: 0 };
    }
    this.tickInProgress = true;
    try {
      const due = await this.outbox.selectDue(limit);
      const counts = { processed: 0, succeeded: 0, retried: 0, permanent: 0 };
      for (const row of due) {
        const claimed = await this.outbox.claim(row.id, row.status);
        if (!claimed) continue;
        counts.processed += 1;
        const outcome = await this.processOne(row);
        if (outcome === 'SUCCEEDED') counts.succeeded += 1;
        else if (outcome === 'RETRIED') counts.retried += 1;
        else counts.permanent += 1;
      }
      return counts;
    } finally {
      this.tickInProgress = false;
    }
  }

  private async processOne(row: OutboxEntity): Promise<'SUCCEEDED' | 'RETRIED' | 'PERMANENT'> {
    this.logger.log(
      `Processing outbox #${row.id} attempt=${row.attempts + 1} req=${row.requestId} key=${row.idempotencyKey}`,
    );

    const result = await this.hcm.deduct(
      row.employeeExternalId,
      row.locationId,
      row.days,
      row.idempotencyKey,
    );

    if (result.ok) {
      // 2xx — but we don't trust HCM has actually applied it (TRD §7.5).
      // Move outbox to SUCCEEDED_PENDING_VERIFY, request to CONFIRMED via
      // the port, commit the reservation locally. Next batch sync verifies.
      try {
        await this.ds.transaction(async (em) => {
          await this.outbox.markSucceededPendingVerify(row.id, result.body, em);
          await this.requestStatus.markConfirmed(row.requestId, em);
          const commit = await this.balances.commitReservation(
            row.employeeExternalId,
            row.locationId,
            row.days,
            em,
          );
          if (!commit.success) {
            // Reservation < days, or row missing. Should be impossible in
            // normal flow, but if it happens we MUST surface it — silent
            // log would corrupt the invariant.
            throw new Error(
              `commitReservation refused for outbox #${row.id} (req=${row.requestId}, days=${row.days}). Forcing transaction rollback.`,
            );
          }
        });
        return 'SUCCEEDED';
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.error(`Commit failed for outbox #${row.id}: ${msg}`);
        // Raise CRITICAL drift in a fresh transaction so the operator sees
        // it. Outbox row stays IN_FLIGHT — the reaper will sweep it on
        // next restart, OR we can also reset it here. We reset to PENDING
        // so it retries (HCM will dedupe on the same idempotency key).
        await this.drift.raise({
          employeeId: row.employeeExternalId,
          locationId: row.locationId,
          source: DriftDetectionSource.OUTBOX_VERIFY,
          expectedAccrued: 0,
          observedAccrued: 0,
          reservedAtDetection: 0,
          severity: DriftSeverity.CRITICAL,
          relatedOutboxId: row.id,
          relatedRequestId: row.requestId,
          notes: `Commit failed after HCM 200: ${msg}. Outbox reset to PENDING.`,
        });
        await this.outbox.forceRetry(row.id, `Commit failed after HCM 200: ${msg}`);
        return 'RETRIED';
      }
    }

    if (result.kind === 'PERMANENT') {
      await this.ds.transaction(async (em) => {
        await this.outbox.markPermanent(row.id, result.message, em);
        await this.requestStatus.markFailed(row.requestId, `HCM rejected: ${result.message}`, em);
        const release = await this.balances.release(
          row.employeeExternalId,
          row.locationId,
          row.days,
          em,
        );
        if (!release.success) {
          // Should never happen but log loudly.
          this.logger.error(
            `Failed to release reservation on permanent failure outbox #${row.id}`,
          );
        }
      });
      return 'PERMANENT';
    }

    // RETRYABLE
    if (row.attempts + 1 >= this.maxAttempts) {
      // Exhausted — degrade to permanent failure semantics.
      await this.ds.transaction(async (em) => {
        await this.outbox.markPermanent(
          row.id,
          `Exhausted after ${this.maxAttempts} attempts: ${result.message}`,
          em,
        );
        await this.requestStatus.markFailed(row.requestId, `HCM unreachable: ${result.message}`, em);
        const release = await this.balances.release(
          row.employeeExternalId,
          row.locationId,
          row.days,
          em,
        );
        if (!release.success) {
          this.logger.error(`Failed to release reservation after exhaustion outbox #${row.id}`);
        }
      });
      return 'PERMANENT';
    }

    const backoffMs = computeBackoffMs(row.attempts + 1);
    const nextAt = new Date(Date.now() + backoffMs);
    await this.outbox.markRetryable(row.id, result.message, nextAt);
    return 'RETRIED';
  }
}
