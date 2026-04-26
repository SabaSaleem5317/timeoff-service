/**
 * Canonical error codes returned in the `{ error: { code } }` envelope (TRD §6).
 * Clients should switch on `code`, not on `message`.
 */
export const ErrorCode = {
  // Submission
  INSUFFICIENT_BALANCE: 'INSUFFICIENT_BALANCE',
  BALANCE_FROZEN: 'BALANCE_FROZEN',
  BALANCE_NOT_FOUND: 'BALANCE_NOT_FOUND',
  OVERLAPPING_REQUEST: 'OVERLAPPING_REQUEST',
  IDEMPOTENCY_KEY_CONFLICT: 'IDEMPOTENCY_KEY_CONFLICT',
  INVALID_DATE_RANGE: 'INVALID_DATE_RANGE',
  REQUEST_TOO_LONG: 'REQUEST_TOO_LONG',

  // Lifecycle / authorization
  REQUEST_NOT_FOUND: 'REQUEST_NOT_FOUND',
  EMPLOYEE_NOT_FOUND: 'EMPLOYEE_NOT_FOUND',
  INVALID_STATUS_TRANSITION: 'INVALID_STATUS_TRANSITION',
  NOT_AUTHORIZED_MANAGER: 'NOT_AUTHORIZED_MANAGER',

  // Sync / drift
  HCM_SILENT_FAILURE_DETECTED: 'HCM_SILENT_FAILURE_DETECTED',
  CANNOT_UNFREEZE_INVARIANT_BROKEN: 'CANNOT_UNFREEZE_INVARIANT_BROKEN',
  DRIFT_NOT_FOUND: 'DRIFT_NOT_FOUND',
  OUTBOX_NOT_FOUND: 'OUTBOX_NOT_FOUND',

  // Generic
  BAD_REQUEST: 'BAD_REQUEST',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
} as const;

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

export interface ErrorEnvelope {
  error: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
  };
}
