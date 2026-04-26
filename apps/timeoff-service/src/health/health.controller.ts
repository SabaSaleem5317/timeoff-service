import { Controller, Get } from '@nestjs/common';

@Controller('health')
export class HealthController {
  @Get()
  check(): { status: 'ok'; service: 'timeoff-service'; uptime: number } {
    return {
      status: 'ok',
      service: 'timeoff-service',
      uptime: process.uptime(),
    };
  }
}
