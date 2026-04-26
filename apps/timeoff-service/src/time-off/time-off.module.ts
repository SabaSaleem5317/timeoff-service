import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { TimeOffRequestEntity } from '../persistence/entities/time-off-request.entity';
import { BalancesModule } from '../balances/balances.module';
import { EmployeesModule } from '../employees/employees.module';
import { HcmSyncModule } from '../hcm-sync/hcm-sync.module';
import { TimeOffService } from './time-off.service';
import { TimeOffController } from './time-off.controller';
import { ManagerController } from './manager.controller';

@Module({
  imports: [
    TypeOrmModule.forFeature([TimeOffRequestEntity]),
    BalancesModule,
    EmployeesModule,
    HcmSyncModule,
  ],
  controllers: [TimeOffController, ManagerController],
  providers: [TimeOffService],
  exports: [TimeOffService],
})
export class TimeOffModule {}
