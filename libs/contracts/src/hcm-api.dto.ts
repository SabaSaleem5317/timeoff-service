import { IsInt, IsPositive, IsString, Min } from 'class-validator';

/**
 * Wire shapes for the realtime HCM API. The mock implements these; the
 * timeoff-service's HcmClient consumes them.
 */

export class HcmDeductRequest {
  @IsInt()
  @IsPositive()
  @Min(1)
  days!: number;
}

export interface HcmDeductResponse {
  employeeId: string;
  locationId: string;
  accruedDays: number;
  appliedDays: number;
  /** ISO timestamp the mock applied the deduct. */
  appliedAt: string;
  /** Echoed back so caller can correlate logs. */
  idempotencyKey: string;
}

export interface HcmBalanceResponse {
  employeeId: string;
  locationId: string;
  accruedDays: number;
  /** ISO timestamp of last HCM-side mutation. */
  asOf: string;
}

/** Header name conventions. */
export const HCM_IDEMPOTENCY_HEADER = 'idempotency-key';

/** HCM error body shape (best-effort — HCM may not be reliable). */
export interface HcmErrorBody {
  code?: string;
  message?: string;
}

export class HcmAdminSetBalanceRequest {
  @IsInt()
  @Min(0)
  accruedDays!: number;
}

export class HcmAdminAnniversaryRequest {
  @IsInt()
  @IsPositive()
  bonusDays!: number;

  @IsString()
  locationId!: string;
}

export class HcmAdminBatchPushRequest {
  @IsString()
  targetUrl!: string;
}

export class HcmAdminFaultCountRequest {
  @IsInt()
  @IsPositive()
  count!: number;
}

export class HcmAdminFaultHttpErrorRequest {
  @IsInt()
  @IsPositive()
  count!: number;

  @IsInt()
  @Min(400)
  status!: number;
}

export class HcmAdminFaultSlowRequest {
  @IsInt()
  @IsPositive()
  count!: number;

  @IsInt()
  @IsPositive()
  delayMs!: number;
}
