/**
 * Request lifecycle (TRD §5.1).
 * Terminal: CONFIRMED, REJECTED, CANCELLED, FAILED.
 * Stalled (recoverable): APPROVED (waiting on HCM), DRIFT_SUSPENDED.
 */
export enum RequestStatus {
  PENDING_APPROVAL = 'PENDING_APPROVAL',
  APPROVED = 'APPROVED',
  CONFIRMED = 'CONFIRMED',
  REJECTED = 'REJECTED',
  CANCELLED = 'CANCELLED',
  FAILED = 'FAILED',
  DRIFT_SUSPENDED = 'DRIFT_SUSPENDED',
}

/**
 * Outbox row lifecycle (TRD §5.2).
 * VERIFIED is terminal-success. FAILED_PERMANENT is terminal-failure.
 * SUCCEEDED_PENDING_VERIFY exists because HCM may 200 without applying — we
 * don't trust the response until the next batch reconciles it.
 */
export enum OutboxStatus {
  PENDING = 'PENDING',
  IN_FLIGHT = 'IN_FLIGHT',
  SUCCEEDED_PENDING_VERIFY = 'SUCCEEDED_PENDING_VERIFY',
  VERIFIED = 'VERIFIED',
  FAILED_RETRYABLE = 'FAILED_RETRYABLE',
  FAILED_PERMANENT = 'FAILED_PERMANENT',
}

export enum OutboxOperationType {
  HCM_DEDUCT = 'HCM_DEDUCT',
}

export enum DriftSeverity {
  INFO = 'INFO',
  WARN = 'WARN',
  CRITICAL = 'CRITICAL',
}

export enum DriftStatus {
  OPEN = 'OPEN',
  ACKNOWLEDGED = 'ACKNOWLEDGED',
  RESOLVED = 'RESOLVED',
}

export enum DriftDetectionSource {
  BATCH = 'BATCH',
  REALTIME_READ = 'REALTIME_READ',
  OUTBOX_VERIFY = 'OUTBOX_VERIFY',
}

export enum SyncType {
  BATCH = 'BATCH',
  REALTIME_READ = 'REALTIME_READ',
}

export enum SyncStatus {
  IN_PROGRESS = 'IN_PROGRESS',
  SUCCESS = 'SUCCESS',
  PARTIAL = 'PARTIAL',
  FAILED = 'FAILED',
}

export enum SyncSource {
  BATCH = 'BATCH',
  REALTIME = 'REALTIME',
  INITIAL = 'INITIAL',
}
