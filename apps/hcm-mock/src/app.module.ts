import { Module } from '@nestjs/common';
import { HcmStateService } from './hcm-state.service';
import { FaultInjectionService } from './fault-injection.service';
import { HcmController } from './hcm.controller';
import { MockAdminController } from './mock-admin.controller';
import { BatchPushService } from './batch-push.service';

@Module({
  controllers: [HcmController, MockAdminController],
  providers: [HcmStateService, FaultInjectionService, BatchPushService],
})
export class AppModule {}
