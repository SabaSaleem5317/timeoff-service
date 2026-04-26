import { Injectable, Logger } from '@nestjs/common';

/**
 * Fault state. Counters decrement as faults are consumed by deduct calls.
 * `silentSuccess` and `httpError` are mutually exclusive per call: silentSuccess
 * is checked first, then httpError, then slow. networkDrop is a separate axis.
 */
interface FaultState {
  silentSuccess: number;
  httpError: { count: number; status: number } | null;
  slow: { count: number; delayMs: number } | null;
  networkDrop: number;
}

export type FaultDecision =
  | { kind: 'NONE' }
  | { kind: 'SILENT_SUCCESS' }
  | { kind: 'HTTP_ERROR'; status: number }
  | { kind: 'SLOW'; delayMs: number }
  | { kind: 'NETWORK_DROP' };

@Injectable()
export class FaultInjectionService {
  private readonly logger = new Logger(FaultInjectionService.name);
  private state: FaultState = this.empty();

  private empty(): FaultState {
    return { silentSuccess: 0, httpError: null, slow: null, networkDrop: 0 };
  }

  reset(): void {
    this.state = this.empty();
    this.logger.log('Fault state cleared');
  }

  scheduleSilentSuccess(count: number): void {
    this.state.silentSuccess += count;
  }

  scheduleHttpError(count: number, status: number): void {
    const existing = this.state.httpError;
    if (existing && existing.status === status) {
      existing.count += count;
    } else {
      this.state.httpError = { count, status };
    }
  }

  scheduleSlow(count: number, delayMs: number): void {
    const existing = this.state.slow;
    if (existing && existing.delayMs === delayMs) {
      existing.count += count;
    } else {
      this.state.slow = { count, delayMs };
    }
  }

  scheduleNetworkDrop(count: number): void {
    this.state.networkDrop += count;
  }

  /**
   * Consume one fault decision for a deduct call. Mutates state by decrementing
   * the matching counter. Designed so each call handles AT MOST ONE fault — if
   * silent-success is queued, that's what happens; if not, fall through to
   * http-error, etc. A "slow + http-error" combo can be expressed by scheduling
   * the slow with the same count as the http-error (the slow fires first as a
   * delay decision; the http-error is decided next).
   *
   * Order of consumption:
   *   1. networkDrop  (most catastrophic — connection never resolves)
   *   2. silentSuccess (return 200 without applying)
   *   3. httpError    (return configured status)
   *   4. slow         (delay then continue normally; this is checked separately
   *                    via `consumeSlowDelay()` for clearer semantics)
   */
  consume(): FaultDecision {
    if (this.state.networkDrop > 0) {
      this.state.networkDrop -= 1;
      return { kind: 'NETWORK_DROP' };
    }
    if (this.state.silentSuccess > 0) {
      this.state.silentSuccess -= 1;
      return { kind: 'SILENT_SUCCESS' };
    }
    if (this.state.httpError && this.state.httpError.count > 0) {
      const status = this.state.httpError.status;
      this.state.httpError.count -= 1;
      if (this.state.httpError.count === 0) {
        this.state.httpError = null;
      }
      return { kind: 'HTTP_ERROR', status };
    }
    return { kind: 'NONE' };
  }

  /**
   * Slow is independent of the success/error decision — it adds a delay to
   * whatever response would otherwise be returned. Consumed once per call.
   */
  consumeSlowDelay(): number {
    if (this.state.slow && this.state.slow.count > 0) {
      const delay = this.state.slow.delayMs;
      this.state.slow.count -= 1;
      if (this.state.slow.count === 0) {
        this.state.slow = null;
      }
      return delay;
    }
    return 0;
  }

  snapshot(): FaultState {
    return {
      silentSuccess: this.state.silentSuccess,
      httpError: this.state.httpError ? { ...this.state.httpError } : null,
      slow: this.state.slow ? { ...this.state.slow } : null,
      networkDrop: this.state.networkDrop,
    };
  }
}
