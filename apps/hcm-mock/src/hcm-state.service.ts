import { Injectable, Logger } from '@nestjs/common';

export interface MockBalance {
  employeeId: string;
  locationId: string;
  accruedDays: number;
  asOf: string;
}

export interface IdempotencyRecord {
  status: number;
  body: unknown;
}

/**
 * In-memory store for the HCM mock. Two maps:
 *  - balances: keyed `${employeeId}:${locationId}`
 *  - idempotencyResponses: keyed by the Idempotency-Key header. The mock
 *    replays the original response on retry without re-applying the mutation.
 *    This is what real HCM-class systems do, and what we test against.
 */
@Injectable()
export class HcmStateService {
  private readonly logger = new Logger(HcmStateService.name);

  private readonly balances = new Map<string, MockBalance>();
  private readonly idempotencyResponses = new Map<string, IdempotencyRecord>();

  private static key(employeeId: string, locationId: string): string {
    return `${employeeId}::${locationId}`;
  }

  reset(): void {
    this.balances.clear();
    this.idempotencyResponses.clear();
    this.logger.log('Mock state reset');
  }

  setBalance(employeeId: string, locationId: string, accruedDays: number): MockBalance {
    const balance: MockBalance = {
      employeeId,
      locationId,
      accruedDays,
      asOf: new Date().toISOString(),
    };
    this.balances.set(HcmStateService.key(employeeId, locationId), balance);
    return balance;
  }

  getBalance(employeeId: string, locationId: string): MockBalance | undefined {
    return this.balances.get(HcmStateService.key(employeeId, locationId));
  }

  listBalances(): MockBalance[] {
    return Array.from(this.balances.values());
  }

  /**
   * Apply a deduct against the stored balance. Used by the deduct endpoint
   * when no fault is configured. Returns the post-deduct balance, or null if
   * insufficient.
   */
  applyDeduct(employeeId: string, locationId: string, days: number): MockBalance | { insufficient: true; current: MockBalance } | null {
    const existing = this.balances.get(HcmStateService.key(employeeId, locationId));
    if (!existing) {
      return null;
    }
    if (existing.accruedDays < days) {
      return { insufficient: true, current: existing };
    }
    const updated: MockBalance = {
      ...existing,
      accruedDays: existing.accruedDays - days,
      asOf: new Date().toISOString(),
    };
    this.balances.set(HcmStateService.key(employeeId, locationId), updated);
    return updated;
  }

  /**
   * Add days to an existing balance (anniversary bonus, admin grant).
   * Creates the row if it doesn't exist.
   */
  addDays(employeeId: string, locationId: string, days: number): MockBalance {
    const existing = this.balances.get(HcmStateService.key(employeeId, locationId));
    const next: MockBalance = existing
      ? { ...existing, accruedDays: existing.accruedDays + days, asOf: new Date().toISOString() }
      : { employeeId, locationId, accruedDays: days, asOf: new Date().toISOString() };
    this.balances.set(HcmStateService.key(employeeId, locationId), next);
    return next;
  }

  recordIdempotency(key: string, status: number, body: unknown): void {
    this.idempotencyResponses.set(key, { status, body });
  }

  getIdempotency(key: string): IdempotencyRecord | undefined {
    return this.idempotencyResponses.get(key);
  }

  /** Test-only: simulate a "fixed" HCM by clearing a cached idempotency
   *  response, so the next retry takes the real code path again. */
  clearIdempotency(key: string): boolean {
    return this.idempotencyResponses.delete(key);
  }
}
