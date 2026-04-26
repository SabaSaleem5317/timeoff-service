import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { TimeOffRequestEntity } from '../persistence/entities/time-off-request.entity';
import { RequestStatusAdapter } from './request-status.adapter';
import { REQUEST_STATUS_PORT } from './request-status.port';

/**
 * Tiny standalone module that owns the RequestStatusPort implementation.
 * Both TimeOffModule (consumer for its own use) and HcmSyncModule (consumer
 * via the port to mark CONFIRMED / FAILED / DRIFT_SUSPENDED) import this,
 * which avoids the TimeOffModule ↔ HcmSyncModule cycle (architect MAJOR).
 */
@Module({
  imports: [TypeOrmModule.forFeature([TimeOffRequestEntity])],
  providers: [
    RequestStatusAdapter,
    { provide: REQUEST_STATUS_PORT, useExisting: RequestStatusAdapter },
  ],
  exports: [REQUEST_STATUS_PORT],
})
export class RequestStatusModule {}
