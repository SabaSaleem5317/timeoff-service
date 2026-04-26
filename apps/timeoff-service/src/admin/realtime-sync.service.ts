import { HttpStatus, Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { DriftDetectionSource, DriftSeverity, ErrorCode, SyncSource } from '@contracts';
import { BusinessError } from '../common/business-error';
import { BalancesService } from '../balances/balances.service';
import { HcmClient } from '../hcm-sync/hcm.client';
import { DriftDetectionService } from '../hcm-sync/drift-detection.service';

/**
 * Triggers a single-row realtime read against HCM and reconciles. Used as
 * an admin tool and as a manual probe after drift events.
 *
 * Wrapped in a transaction (architect MAJOR): observation, drift event, and
 * any freeze decision must commit atomically — otherwise an admin would see
 * the balance update but no drift event recorded.
 */
@Injectable()
export class RealtimeSyncService {
  constructor(
    private readonly hcm: HcmClient,
    private readonly balances: BalancesService,
    private readonly drift: DriftDetectionService,
    @InjectDataSource() private readonly ds: DataSource,
  ) {}

  async refresh(employeeId: string, locationId: string): Promise<{
    previousAccrued: number;
    observedAccrued: number;
    drifted: boolean;
    frozen: boolean;
  }> {
    const result = await this.hcm.getBalance(employeeId, locationId);
    if (!result.ok) {
      // Map HCM unreachability to 502 BAD_GATEWAY (semantically correct vs
      // 409 CONFLICT — dev MINOR).
      throw new BusinessError(
        'HCM_UNREACHABLE',
        `HCM realtime read failed: ${result.message}`,
        HttpStatus.BAD_GATEWAY,
      );
    }

    return this.ds.transaction(async (em) => {
      const prior = await this.balances.findOptional(employeeId, locationId);
      const priorAccrued = prior?.accruedDays ?? 0;
      const reserved = prior?.reservedDays ?? 0;

      await this.balances.applySyncObservation(
        employeeId,
        locationId,
        result.body.accruedDays,
        SyncSource.REALTIME,
        em,
      );

      const drifted = !!prior && priorAccrued !== result.body.accruedDays;
      if (drifted) {
        const severity =
          result.body.accruedDays < reserved
            ? DriftSeverity.CRITICAL
            : result.body.accruedDays > priorAccrued
              ? DriftSeverity.INFO
              : DriftSeverity.WARN;
        await this.drift.raise(
          {
            employeeId,
            locationId,
            source: DriftDetectionSource.REALTIME_READ,
            expectedAccrued: priorAccrued,
            observedAccrued: result.body.accruedDays,
            reservedAtDetection: reserved,
            severity,
            notes: 'Realtime read revealed mismatch',
          },
          em,
        );
      }

      // Freeze decision based on FINAL state — moved out of applySyncObservation
      // for separation of concerns.
      const freezeResult = await this.balances.freezeIfInvariantBroken(
        employeeId,
        locationId,
        'HCM realtime sync',
        em,
      );
      // Suppress unused result var
      void ErrorCode;

      return {
        previousAccrued: priorAccrued,
        observedAccrued: result.body.accruedDays,
        drifted,
        frozen: freezeResult.froze || (prior?.frozen === 1),
      };
    });
  }
}
