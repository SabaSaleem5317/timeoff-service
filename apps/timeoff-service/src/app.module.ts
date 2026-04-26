import { Module } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { PersistenceModule } from './persistence/persistence.module';
import { EmployeesModule } from './employees/employees.module';
import { BalancesModule } from './balances/balances.module';
import { TimeOffModule } from './time-off/time-off.module';
import { HcmSyncModule } from './hcm-sync/hcm-sync.module';
import { RequestStatusModule } from './request-status/request-status.module';
import { AdminModule } from './admin/admin.module';
import { HealthModule } from './health/health.module';

@Module({
  imports: [
    ScheduleModule.forRoot(),
    PersistenceModule,
    EmployeesModule,
    BalancesModule,
    RequestStatusModule,
    HcmSyncModule,
    TimeOffModule,
    AdminModule,
    HealthModule,
  ],
})
export class AppModule {}
