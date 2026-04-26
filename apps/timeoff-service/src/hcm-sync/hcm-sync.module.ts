import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { OutboxEntity } from '../persistence/entities/outbox.entity';
import { DriftEventEntity } from '../persistence/entities/drift-event.entity';
import { SyncAuditEntity } from '../persistence/entities/sync-audit.entity';
import { BalancesModule } from '../balances/balances.module';
import { RequestStatusModule } from '../request-status/request-status.module';
import { OutboxService } from './outbox.service';
import { OUTBOX_PORT } from './outbox.port';
import { HcmClient } from './hcm.client';
import { OutboxWorker } from './outbox.worker';
import { DriftDetectionService } from './drift-detection.service';
import { BatchSyncService } from './batch-sync.service';
import { BatchSyncController } from './batch-sync.controller';

/**
 * Wires the HCM sync subsystem:
 *  - HcmClient (HTTP, idempotency, classification)
 *  - OutboxService + OutboxWorker (drain → HCM, retry, exhaust)
 *  - BatchSync + DriftDetection (HCM → us, reconciliation)
 *
 * Imports RequestStatusModule rather than TimeOffModule to avoid a cycle:
 * the worker and batch-sync flip request status via the port, never via the
 * TimeOff service or its repo directly.
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([OutboxEntity, DriftEventEntity, SyncAuditEntity]),
    BalancesModule,
    RequestStatusModule,
  ],
  controllers: [BatchSyncController],
  providers: [
    OutboxService,
    { provide: OUTBOX_PORT, useExisting: OutboxService },
    HcmClient,
    OutboxWorker,
    DriftDetectionService,
    BatchSyncService,
  ],
  exports: [
    OutboxService,
    OUTBOX_PORT,
    HcmClient,
    OutboxWorker,
    DriftDetectionService,
    BatchSyncService,
  ],
})
export class HcmSyncModule {}
