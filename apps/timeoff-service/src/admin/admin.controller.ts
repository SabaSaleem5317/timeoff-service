import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  ParseIntPipe,
  Post,
  Query,
} from '@nestjs/common';
import { IsOptional, IsString, MaxLength } from 'class-validator';
import { DriftStatus, OutboxStatus } from '@contracts';
import { BalancesService } from '../balances/balances.service';
import { OutboxService } from '../hcm-sync/outbox.service';
import { DriftDetectionService } from '../hcm-sync/drift-detection.service';
import { RealtimeSyncService } from './realtime-sync.service';

class ResolveDriftDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}

class UnfreezeDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

@Controller('admin')
export class AdminController {
  constructor(
    private readonly balances: BalancesService,
    private readonly outbox: OutboxService,
    private readonly drift: DriftDetectionService,
    private readonly realtime: RealtimeSyncService,
  ) {}

  // ---- Drift ----

  @Get('drift')
  async listDrift(@Query('status') status?: string): Promise<unknown[]> {
    const filter = status
      ? (status.split(',').map((s) => s.trim().toUpperCase() as DriftStatus))
      : undefined;
    return this.drift.list(filter);
  }

  @Post('drift/:id/acknowledge')
  @HttpCode(HttpStatus.OK)
  acknowledgeDrift(@Param('id', ParseIntPipe) id: number, @Body() body: ResolveDriftDto) {
    return this.drift.setStatus(id, DriftStatus.ACKNOWLEDGED, body.notes);
  }

  @Post('drift/:id/resolve')
  @HttpCode(HttpStatus.OK)
  resolveDrift(@Param('id', ParseIntPipe) id: number, @Body() body: ResolveDriftDto) {
    return this.drift.setStatus(id, DriftStatus.RESOLVED, body.notes);
  }

  // ---- Balances ----

  @Post('balances/:employeeId/:locationId/unfreeze')
  @HttpCode(HttpStatus.OK)
  async unfreeze(
    @Param('employeeId') employeeId: string,
    @Param('locationId') locationId: string,
    @Body() _body: UnfreezeDto,
  ): Promise<{ ok: true }> {
    await this.balances.unfreeze(employeeId, locationId);
    return { ok: true };
  }

  // ---- Outbox ----

  @Get('outbox')
  async listOutbox(@Query('status') status?: string): Promise<unknown[]> {
    const filter = status
      ? (status.split(',').map((s) => s.trim().toUpperCase() as OutboxStatus))
      : [
          OutboxStatus.PENDING,
          OutboxStatus.IN_FLIGHT,
          OutboxStatus.SUCCEEDED_PENDING_VERIFY,
          OutboxStatus.FAILED_RETRYABLE,
          OutboxStatus.FAILED_PERMANENT,
        ];
    return this.outbox.listByStatus(filter);
  }

  @Post('outbox/:id/retry')
  @HttpCode(HttpStatus.OK)
  async retryOutbox(@Param('id', ParseIntPipe) id: number): Promise<{ ok: true }> {
    const result = await this.outbox.forceRetry(id);
    if (!result.found) {
      throw new NotFoundException({ code: 'OUTBOX_NOT_FOUND', message: `Outbox row ${id} not found` });
    }
    return { ok: true };
  }

  // ---- Realtime sync ----

  @Post('sync/realtime/:employeeId/:locationId')
  @HttpCode(HttpStatus.OK)
  realtimeSync(
    @Param('employeeId') employeeId: string,
    @Param('locationId') locationId: string,
  ): Promise<unknown> {
    return this.realtime.refresh(employeeId, locationId);
  }
}
