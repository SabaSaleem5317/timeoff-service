import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { EmployeeEntity } from '../persistence/entities/employee.entity';

@Injectable()
export class EmployeeRepository {
  constructor(
    @InjectRepository(EmployeeEntity)
    private readonly repo: Repository<EmployeeEntity>,
  ) {}

  findByExternalId(externalId: string): Promise<EmployeeEntity | null> {
    return this.repo.findOne({ where: { externalId } });
  }

  count(): Promise<number> {
    return this.repo.count();
  }

  saveAll(employees: EmployeeEntity[]): Promise<EmployeeEntity[]> {
    return this.repo.save(employees);
  }
}
