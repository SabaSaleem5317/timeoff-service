import type { EntityManager } from 'typeorm';
import { OutboxOperationType } from '@contracts';

export interface EnqueueOutboxInput {
  operationType: OutboxOperationType;
  requestId: string;
  employeeId: string;
  locationId: string;
  days: number;
  /** Idempotency key sent to HCM. Defaults to requestId — making the request
   *  ID double as the HCM dedupe key. */
  idempotencyKey?: string;
}

/**
 * Port that the TimeOff approval flow uses to schedule an HCM deduct.
 * Adapter is OutboxService (Stage 6). Defined here so Stage 5 can reference
 * the interface without depending on the implementation module.
 */
export const OUTBOX_PORT = Symbol('OUTBOX_PORT');

export interface OutboxPort {
  enqueue(input: EnqueueOutboxInput, em?: EntityManager): Promise<{ id: number; idempotencyKey: string }>;
}
