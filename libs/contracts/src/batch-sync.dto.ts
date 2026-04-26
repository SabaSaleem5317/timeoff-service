import { Type } from 'class-transformer';
import { ArrayMinSize, IsArray, IsInt, IsISO8601, IsString, Min, ValidateNested } from 'class-validator';

/**
 * The shape HCM POSTs to /api/hcm/batch (TRD §6.3).
 */
export class HcmBatchEntry {
  @IsString()
  employeeId!: string;

  @IsString()
  locationId!: string;

  @IsInt()
  @Min(0)
  accruedDays!: number;
}

export class HcmBatchPayload {
  @IsString()
  correlationId!: string;

  @IsISO8601()
  generatedAt!: string;

  @IsArray()
  @ArrayMinSize(0)
  @ValidateNested({ each: true })
  @Type(() => HcmBatchEntry)
  balances!: HcmBatchEntry[];
}

export interface HcmBatchSyncSummary {
  syncId: number;
  correlationId: string;
  recordsReceived: number;
  recordsCreated: number;
  recordsUpdated: number;
  driftsDetected: number;
  status: 'SUCCESS' | 'PARTIAL' | 'FAILED';
}
