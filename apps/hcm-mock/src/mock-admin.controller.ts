import { Body, Controller, HttpCode, HttpStatus, Param, Post } from '@nestjs/common';
import {
  HcmAdminAnniversaryRequest,
  HcmAdminBatchPushRequest,
  HcmAdminFaultCountRequest,
  HcmAdminFaultHttpErrorRequest,
  HcmAdminFaultSlowRequest,
  HcmAdminSetBalanceRequest,
} from '@contracts';
import { HcmStateService } from './hcm-state.service';
import { FaultInjectionService } from './fault-injection.service';
import { BatchPushService } from './batch-push.service';

/**
 * Mock-only admin endpoints (NOT present on real HCM). Tests and the demo
 * use these to set up scenarios deterministically.
 *
 * Routes are namespaced under `_mock` so they can never collide with the
 * emulated HCM contract.
 */
@Controller('_mock')
export class MockAdminController {
  constructor(
    private readonly state: HcmStateService,
    private readonly faults: FaultInjectionService,
    private readonly batchPush: BatchPushService,
  ) {}

  // --- Reset ---

  @Post('reset')
  @HttpCode(HttpStatus.OK)
  reset(): { ok: true } {
    this.state.reset();
    this.faults.reset();
    return { ok: true };
  }

  @Post('idempotency/:key/forget')
  @HttpCode(HttpStatus.OK)
  forgetIdempotency(@Param('key') key: string): { ok: true; cleared: boolean } {
    return { ok: true, cleared: this.state.clearIdempotency(key) };
  }

  // --- Balance manipulation ---

  @Post('balances/:employeeId/:locationId')
  @HttpCode(HttpStatus.OK)
  setBalance(
    @Param('employeeId') employeeId: string,
    @Param('locationId') locationId: string,
    @Body() body: HcmAdminSetBalanceRequest,
  ): { ok: true; accruedDays: number } {
    const balance = this.state.setBalance(employeeId, locationId, body.accruedDays);
    return { ok: true, accruedDays: balance.accruedDays };
  }

  @Post('anniversary/:employeeId')
  @HttpCode(HttpStatus.OK)
  anniversary(
    @Param('employeeId') employeeId: string,
    @Body() body: HcmAdminAnniversaryRequest,
  ): { ok: true; accruedDays: number } {
    const balance = this.state.addDays(employeeId, body.locationId, body.bonusDays);
    return { ok: true, accruedDays: balance.accruedDays };
  }

  // --- Fault injection ---

  @Post('fault/silent-success')
  @HttpCode(HttpStatus.OK)
  silentSuccess(@Body() body: HcmAdminFaultCountRequest): { ok: true } {
    this.faults.scheduleSilentSuccess(body.count);
    return { ok: true };
  }

  @Post('fault/http-error')
  @HttpCode(HttpStatus.OK)
  httpError(@Body() body: HcmAdminFaultHttpErrorRequest): { ok: true } {
    this.faults.scheduleHttpError(body.count, body.status);
    return { ok: true };
  }

  @Post('fault/slow')
  @HttpCode(HttpStatus.OK)
  slow(@Body() body: HcmAdminFaultSlowRequest): { ok: true } {
    this.faults.scheduleSlow(body.count, body.delayMs);
    return { ok: true };
  }

  @Post('fault/network-drop')
  @HttpCode(HttpStatus.OK)
  networkDrop(@Body() body: HcmAdminFaultCountRequest): { ok: true } {
    this.faults.scheduleNetworkDrop(body.count);
    return { ok: true };
  }

  @Post('fault/clear')
  @HttpCode(HttpStatus.OK)
  clearFaults(): { ok: true } {
    this.faults.reset();
    return { ok: true };
  }

  // --- Batch push (mock → timeoff-service) ---

  @Post('batch/push')
  @HttpCode(HttpStatus.OK)
  async batchPushPost(@Body() body: HcmAdminBatchPushRequest): Promise<{ status: number; body: unknown }> {
    return this.batchPush.pushTo(body.targetUrl);
  }

  @Post('batch/preview')
  @HttpCode(HttpStatus.OK)
  preview(): { payload: ReturnType<BatchPushService['buildPayload']> } {
    return { payload: this.batchPush.buildPayload() };
  }
}
