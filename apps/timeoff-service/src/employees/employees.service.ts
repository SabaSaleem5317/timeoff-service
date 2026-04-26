import { Injectable } from '@nestjs/common';
import { BusinessError } from '../common/business-error';
import { ErrorCode } from '@contracts';
import { EmployeeRepository } from './employee.repository';
import type { EmployeeEntity } from '../persistence/entities/employee.entity';

@Injectable()
export class EmployeesService {
  constructor(private readonly repo: EmployeeRepository) {}

  async getOrThrow(externalId: string): Promise<EmployeeEntity> {
    const emp = await this.repo.findByExternalId(externalId);
    if (!emp) {
      throw BusinessError.notFound(ErrorCode.EMPLOYEE_NOT_FOUND, `Employee ${externalId} not found`);
    }
    return emp;
  }

  async assertManagerOf(managerExternalId: string, employeeExternalId: string): Promise<void> {
    const employee = await this.getOrThrow(employeeExternalId);
    if (employee.managerExternalId !== managerExternalId) {
      throw BusinessError.forbidden(
        ErrorCode.NOT_AUTHORIZED_MANAGER,
        `Manager ${managerExternalId} is not authorised to act on requests for ${employeeExternalId}`,
      );
    }
  }
}
