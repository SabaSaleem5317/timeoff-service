import { Controller, Get, Param } from '@nestjs/common';
import { BalancesService } from './balances.service';
import type { BalanceView } from './balance.dto';

@Controller('employees/:employeeId/balances')
export class BalancesController {
  constructor(private readonly balances: BalancesService) {}

  @Get()
  async list(@Param('employeeId') employeeId: string): Promise<{ employeeId: string; balances: BalanceView[] }> {
    const items = await this.balances.listForEmployee(employeeId);
    return { employeeId, balances: items };
  }

  @Get(':locationId')
  async getOne(
    @Param('employeeId') employeeId: string,
    @Param('locationId') locationId: string,
  ): Promise<BalanceView> {
    const row = await this.balances.getOrThrow(employeeId, locationId);
    return this.balances.toView(row);
  }
}
