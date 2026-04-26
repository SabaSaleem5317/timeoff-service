import type { EntityManager } from 'typeorm';

/**
 * Port (TimeOff side) that HcmSync calls to mutate request status during
 * sync lifecycle events. Lets HcmSync stay decoupled from the
 * `time_off_requests` schema — symmetric with `OUTBOX_PORT` going the other
 * direction (TRD §3 module diagram).
 *
 * All methods accept an optional EntityManager so callers can compose them
 * into a wider transaction (drift detection + outbox mutation must stay
 * atomic with the request status change).
 */
export const REQUEST_STATUS_PORT = Symbol('REQUEST_STATUS_PORT');

export interface RequestStatusPort {
  /** HCM 2xx confirmed — move APPROVED → CONFIRMED. */
  markConfirmed(requestId: string, em?: EntityManager): Promise<void>;

  /** HCM hard-failed — move APPROVED → FAILED with reason. */
  markFailed(requestId: string, reason: string, em?: EntityManager): Promise<void>;

  /** Silent-200 detected by batch — move CONFIRMED → DRIFT_SUSPENDED. */
  suspendForDrift(requestId: string, em?: EntityManager): Promise<void>;
}
