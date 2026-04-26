import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpException,
  HttpStatus,
  Logger,
  NotFoundException,
  Param,
  Post,
} from '@nestjs/common';
import {
  HcmDeductRequest,
  HCM_IDEMPOTENCY_HEADER,
  HcmBalanceResponse,
  HcmDeductResponse,
} from '@contracts';
import { HcmStateService } from './hcm-state.service';
import { FaultInjectionService } from './fault-injection.service';

/**
 * Emulated HCM endpoints — these mimic the realtime HCM contract that
 * timeoff-service's HcmClient calls. Fault injection is consumed inside the
 * deduct path so production tests can deterministically reproduce
 * silent-success, transient errors, and timeouts.
 */
@Controller('hcm/v1/balances')
export class HcmController {
  private readonly logger = new Logger(HcmController.name);

  constructor(
    private readonly state: HcmStateService,
    private readonly faults: FaultInjectionService,
  ) {}

  @Get(':employeeId/:locationId')
  async getBalance(
    @Param('employeeId') employeeId: string,
    @Param('locationId') locationId: string,
  ): Promise<HcmBalanceResponse> {
    const slow = this.faults.consumeSlowDelay();
    if (slow > 0) {
      await this.delay(slow);
    }
    const balance = this.state.getBalance(employeeId, locationId);
    if (!balance) {
      throw new NotFoundException({
        code: 'BALANCE_NOT_FOUND',
        message: `No balance for ${employeeId}/${locationId}`,
      });
    }
    return {
      employeeId: balance.employeeId,
      locationId: balance.locationId,
      accruedDays: balance.accruedDays,
      asOf: balance.asOf,
    };
  }

  @Post(':employeeId/:locationId/deduct')
  @HttpCode(HttpStatus.OK)
  async deduct(
    @Param('employeeId') employeeId: string,
    @Param('locationId') locationId: string,
    @Body() body: HcmDeductRequest,
    @Headers(HCM_IDEMPOTENCY_HEADER) idempotencyKey: string | undefined,
  ): Promise<HcmDeductResponse> {
    if (!idempotencyKey || idempotencyKey.trim() === '') {
      throw new BadRequestException({
        code: 'MISSING_IDEMPOTENCY_KEY',
        message: 'Idempotency-Key header is required for deduct operations',
      });
    }

    // Replay path: if we've seen this key, return the original response.
    const replay = this.state.getIdempotency(idempotencyKey);
    if (replay) {
      this.logger.log(`Idempotency replay for key ${idempotencyKey}`);
      if (replay.status >= 200 && replay.status < 300) {
        return replay.body as HcmDeductResponse;
      }
      throw new HttpException(replay.body as object, replay.status);
    }

    const slow = this.faults.consumeSlowDelay();
    if (slow > 0) {
      await this.delay(slow);
    }

    const decision = this.faults.consume();

    switch (decision.kind) {
      case 'NETWORK_DROP':
        await this.delay(60_000);
        return this.realDeduct(employeeId, locationId, body.days, idempotencyKey);

      case 'SILENT_SUCCESS': {
        // Return a successful-looking response without applying the deduct.
        // State is unchanged. This is THE silent-200 case the system is built
        // to detect via subsequent batch reconciliation.
        const current = this.state.getBalance(employeeId, locationId);
        const accrued = current?.accruedDays ?? 0;
        const response: HcmDeductResponse = {
          employeeId,
          locationId,
          accruedDays: accrued,
          appliedDays: body.days,
          appliedAt: new Date().toISOString(),
          idempotencyKey,
        };
        this.state.recordIdempotency(idempotencyKey, HttpStatus.OK, response);
        this.logger.warn(`SILENT-SUCCESS deduct for ${employeeId}/${locationId} key=${idempotencyKey}`);
        return response;
      }

      case 'HTTP_ERROR': {
        const errPayload = { code: 'HCM_FAULT_INJECTED', message: `Injected HTTP ${decision.status}` };
        // Dedupe 4xx (the request was rejected — retry will get the same answer).
        // Do NOT dedupe 5xx (transient — retry should actually re-attempt).
        if (decision.status < 500) {
          this.state.recordIdempotency(idempotencyKey, decision.status, errPayload);
        }
        throw new HttpException(errPayload, decision.status);
      }

      case 'NONE':
      default:
        return this.realDeduct(employeeId, locationId, body.days, idempotencyKey);
    }
  }

  private realDeduct(
    employeeId: string,
    locationId: string,
    days: number,
    idempotencyKey: string,
  ): HcmDeductResponse {
    const result = this.state.applyDeduct(employeeId, locationId, days);
    if (result === null) {
      const err = { code: 'BALANCE_NOT_FOUND', message: `No balance for ${employeeId}/${locationId}` };
      this.state.recordIdempotency(idempotencyKey, HttpStatus.NOT_FOUND, err);
      throw new NotFoundException(err);
    }
    if ('insufficient' in result) {
      const err = {
        code: 'INSUFFICIENT_BALANCE',
        message: `Insufficient balance: have ${result.current.accruedDays}, requested ${days}`,
      };
      this.state.recordIdempotency(idempotencyKey, HttpStatus.CONFLICT, err);
      throw new ConflictException(err);
    }
    const response: HcmDeductResponse = {
      employeeId: result.employeeId,
      locationId: result.locationId,
      accruedDays: result.accruedDays,
      appliedDays: days,
      appliedAt: result.asOf,
      idempotencyKey,
    };
    this.state.recordIdempotency(idempotencyKey, HttpStatus.OK, response);
    return response;
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
