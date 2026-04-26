import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import axios, { AxiosError, AxiosInstance } from 'axios';
import {
  HCM_IDEMPOTENCY_HEADER,
  HcmBalanceResponse,
  HcmDeductResponse,
} from '@contracts';

export const HCM_BASE_URL = 'HCM_BASE_URL';
export const HCM_REQUEST_TIMEOUT_MS = 'HCM_REQUEST_TIMEOUT_MS';

/**
 * Discriminated result type. Permanent failures (4xx) and retryable failures
 * (5xx, timeouts, network errors) are explicit, not exception-based.
 *
 * The 4xx → permanent / 5xx → retryable / timeout → retryable mapping is
 * documented inline; the only special-case is 408 and 429 which are retryable
 * even though they're 4xx-class.
 */
export type HcmCallResult<T> =
  | { ok: true; status: number; body: T }
  | { ok: false; kind: 'PERMANENT'; status: number; body: unknown; message: string }
  | { ok: false; kind: 'RETRYABLE'; status: number | null; body: unknown; message: string };

@Injectable()
export class HcmClient {
  private readonly logger = new Logger(HcmClient.name);
  private readonly http: AxiosInstance;

  constructor(
    @Optional() @Inject(HCM_BASE_URL) baseUrl?: string,
    @Optional() @Inject(HCM_REQUEST_TIMEOUT_MS) timeoutMs?: number,
  ) {
    const resolvedBase = baseUrl ?? process.env.HCM_BASE_URL ?? 'http://localhost:3100';
    const resolvedTimeout =
      timeoutMs ?? parseInt(process.env.HCM_REQUEST_TIMEOUT_MS ?? '5000', 10);
    this.http = axios.create({
      baseURL: resolvedBase,
      timeout: resolvedTimeout,
      // Validate any status — we want to inspect 4xx/5xx ourselves rather
      // than let axios throw.
      validateStatus: () => true,
    });
    this.logger.log(`HcmClient base=${resolvedBase} timeout=${resolvedTimeout}ms`);
  }

  async deduct(
    employeeId: string,
    locationId: string,
    days: number,
    idempotencyKey: string,
  ): Promise<HcmCallResult<HcmDeductResponse>> {
    try {
      const res = await this.http.post(
        `/hcm/v1/balances/${encodeURIComponent(employeeId)}/${encodeURIComponent(locationId)}/deduct`,
        { days },
        { headers: { [HCM_IDEMPOTENCY_HEADER]: idempotencyKey } },
      );
      return this.classify(res.status, res.data);
    } catch (err) {
      return this.classifyError(err);
    }
  }

  async getBalance(
    employeeId: string,
    locationId: string,
  ): Promise<HcmCallResult<HcmBalanceResponse>> {
    try {
      const res = await this.http.get(
        `/hcm/v1/balances/${encodeURIComponent(employeeId)}/${encodeURIComponent(locationId)}`,
      );
      return this.classify(res.status, res.data);
    } catch (err) {
      return this.classifyError(err);
    }
  }

  private classify<T>(status: number, body: unknown): HcmCallResult<T> {
    if (status >= 200 && status < 300) {
      return { ok: true, status, body: body as T };
    }
    // 408 Request Timeout, 429 Too Many Requests — retryable even though 4xx.
    if (status === 408 || status === 429) {
      return {
        ok: false,
        kind: 'RETRYABLE',
        status,
        body,
        message: `HCM returned ${status} (retryable 4xx)`,
      };
    }
    if (status >= 400 && status < 500) {
      return {
        ok: false,
        kind: 'PERMANENT',
        status,
        body,
        message: this.extractMessage(body) ?? `HCM returned ${status}`,
      };
    }
    return {
      ok: false,
      kind: 'RETRYABLE',
      status,
      body,
      message: this.extractMessage(body) ?? `HCM returned ${status}`,
    };
  }

  private classifyError<T>(err: unknown): HcmCallResult<T> {
    if (axios.isAxiosError(err)) {
      const ae = err as AxiosError;
      // No HTTP response means network error / timeout / connection refused
      // — all retryable.
      if (!ae.response) {
        const msg =
          ae.code === 'ECONNABORTED'
            ? 'HCM request timed out'
            : `HCM network error code=${ae.code ?? 'unknown'} msg=${ae.message ?? '?'}`;
        this.logger.warn(`HCM call failed (no response): ${msg}`);
        return {
          ok: false,
          kind: 'RETRYABLE',
          status: null,
          body: null,
          message: msg,
        };
      }
      return this.classify(ae.response.status, ae.response.data);
    }
    const msg = err instanceof Error ? `${err.name}: ${err.message}` : 'Unknown error calling HCM';
    this.logger.warn(`HCM call failed (non-axios): ${msg}`);
    return {
      ok: false,
      kind: 'RETRYABLE',
      status: null,
      body: null,
      message: msg,
    };
  }

  private extractMessage(body: unknown): string | undefined {
    if (body && typeof body === 'object') {
      const b = body as Record<string, unknown>;
      if (typeof b.message === 'string') return b.message;
      if (b.error && typeof b.error === 'object' && b.error !== null) {
        const inner = (b.error as Record<string, unknown>).message;
        if (typeof inner === 'string') return inner;
      }
    }
    return undefined;
  }
}
