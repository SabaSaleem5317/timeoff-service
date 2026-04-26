import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post } from '@nestjs/common';
import { TimeOffService } from './time-off.service';
import { ApproveRequestDto, RejectRequestDto } from './dto/decision.dto';
import type { TimeOffRequestView } from './dto/time-off-response.dto';

@Controller()
export class ManagerController {
  constructor(private readonly service: TimeOffService) {}

  @Get('managers/:managerId/queue')
  queue(@Param('managerId') managerId: string): Promise<TimeOffRequestView[]> {
    return this.service.listPendingForManager(managerId);
  }

  @Post('time-off/:requestId/approve')
  @HttpCode(HttpStatus.OK)
  approve(
    @Param('requestId') requestId: string,
    @Body() body: ApproveRequestDto,
  ): Promise<TimeOffRequestView> {
    return this.service.approve(requestId, body.managerId);
  }

  @Post('time-off/:requestId/reject')
  @HttpCode(HttpStatus.OK)
  reject(
    @Param('requestId') requestId: string,
    @Body() body: RejectRequestDto,
  ): Promise<TimeOffRequestView> {
    return this.service.reject(requestId, body.managerId, body.reason);
  }
}
