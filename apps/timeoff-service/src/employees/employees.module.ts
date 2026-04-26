import { Module, OnModuleInit } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { EmployeeEntity } from '../persistence/entities/employee.entity';
import { BalanceEntity } from '../persistence/entities/balance.entity';
import { EmployeeRepository } from './employee.repository';
import { EmployeesService } from './employees.service';
import { SeedService } from './seed.service';

@Module({
  imports: [TypeOrmModule.forFeature([EmployeeEntity, BalanceEntity])],
  providers: [EmployeeRepository, EmployeesService, SeedService],
  exports: [EmployeesService, EmployeeRepository],
})
export class EmployeesModule implements OnModuleInit {
  constructor(private readonly seed: SeedService) {}

  async onModuleInit(): Promise<void> {
    if (process.env.SKIP_SEED === 'true') return;
    await this.seed.runIfEmpty();
  }
}
