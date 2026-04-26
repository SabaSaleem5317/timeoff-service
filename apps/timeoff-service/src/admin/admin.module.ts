import { Module } from '@nestjs/common';
import { BalancesModule } from '../balances/balances.module';
import { HcmSyncModule } from '../hcm-sync/hcm-sync.module';
import { AdminController } from './admin.controller';
import { RealtimeSyncService } from './realtime-sync.service';

@Module({
  imports: [BalancesModule, HcmSyncModule],
  controllers: [AdminController],
  providers: [RealtimeSyncService],
})
export class AdminModule {}
