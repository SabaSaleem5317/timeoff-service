import { Body, Controller, HttpCode, HttpStatus, Post } from '@nestjs/common';
import { HcmBatchPayload, HcmBatchSyncSummary } from '@contracts';
import { BatchSyncService } from './batch-sync.service';

@Controller('hcm')
export class BatchSyncController {
  constructor(private readonly service: BatchSyncService) {}

  @Post('batch')
  @HttpCode(HttpStatus.OK)
  ingest(@Body() body: HcmBatchPayload): Promise<HcmBatchSyncSummary> {
    return this.service.ingest(body);
  }
}
