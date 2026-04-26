import { Injectable, Logger } from '@nestjs/common';
import type { HcmBatchPayload, HcmBatchEntry } from '@contracts';
import { HcmStateService } from './hcm-state.service';

/**
 * Builds a full-corpus batch payload from current mock state and POSTs it
 * to a target URL (typically timeoff-service's /api/hcm/batch).
 *
 * Uses the global fetch API (Node 18+). Returns the target's response
 * body for test inspection.
 */
@Injectable()
export class BatchPushService {
  private readonly logger = new Logger(BatchPushService.name);

  constructor(private readonly state: HcmStateService) {}

  buildPayload(correlationId?: string): HcmBatchPayload {
    const balances: HcmBatchEntry[] = this.state.listBalances().map((b) => ({
      employeeId: b.employeeId,
      locationId: b.locationId,
      accruedDays: b.accruedDays,
    }));
    return {
      correlationId: correlationId ?? `mock_batch_${Date.now()}`,
      generatedAt: new Date().toISOString(),
      balances,
    };
  }

  async pushTo(targetUrl: string, correlationId?: string): Promise<{ status: number; body: unknown }> {
    const payload = this.buildPayload(correlationId);
    this.logger.log(`Pushing batch with ${payload.balances.length} entries to ${targetUrl}`);
    const res = await fetch(targetUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    return { status: res.status, body };
  }
}
