import { Body, Controller, Get, Headers, HttpCode, HttpStatus, Param, Post } from '@nestjs/common';
import { TimeOffService } from './time-off.service';
import { SubmitTimeOffRequestDto } from './dto/submit-request.dto';
import type { SubmitResponse, TimeOffRequestView } from './dto/time-off-response.dto';

@Controller('employees/:employeeId/time-off')
export class TimeOffController {
  constructor(private readonly service: TimeOffService) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  submit(
    @Param('employeeId') employeeId: string,
    @Body() body: SubmitTimeOffRequestDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ): Promise<SubmitResponse> {
    return this.service.submit(employeeId, body, idempotencyKey);
  }

  @Get()
  list(@Param('employeeId') employeeId: string): Promise<TimeOffRequestView[]> {
    return this.service.listRequestsForEmployee(employeeId);
  }

  @Get(':requestId')
  getOne(
    @Param('employeeId') employeeId: string,
    @Param('requestId') requestId: string,
  ): Promise<TimeOffRequestView> {
    return this.service.getRequestForEmployee(employeeId, requestId);
  }

  @Post(':requestId/cancel')
  @HttpCode(HttpStatus.OK)
  cancel(
    @Param('employeeId') employeeId: string,
    @Param('requestId') requestId: string,
  ): Promise<TimeOffRequestView> {
    return this.service.cancelByEmployee(employeeId, requestId);
  }
}
