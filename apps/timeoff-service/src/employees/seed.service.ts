import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { join } from 'path';
import { readFileSync } from 'fs';
import { EmployeeEntity } from '../persistence/entities/employee.entity';
import { BalanceEntity } from '../persistence/entities/balance.entity';
import { SyncSource } from '@contracts';

interface SeedShape {
  employees: Array<{
    externalId: string;
    name: string;
    email: string;
    managerExternalId: string | null;
    homeLocationId: string;
    hireDate: string;
  }>;
  balances: Array<{
    employeeExternalId: string;
    locationId: string;
    accruedDays: number;
  }>;
}

/**
 * Idempotent seeder: only runs if the employees table is empty. Reads
 * `fixtures/seed.json` to give the dev/demo a deterministic starting state.
 */
@Injectable()
export class SeedService {
  private readonly logger = new Logger(SeedService.name);

  constructor(
    @InjectRepository(EmployeeEntity) private readonly employees: Repository<EmployeeEntity>,
    @InjectRepository(BalanceEntity) private readonly balances: Repository<BalanceEntity>,
  ) {}

  async runIfEmpty(): Promise<{ ran: boolean; employees: number; balances: number }> {
    const existing = await this.employees.count();
    if (existing > 0) {
      this.logger.log(`Skipping seed; ${existing} employees already present`);
      return { ran: false, employees: 0, balances: 0 };
    }
    return this.run();
  }

  async run(): Promise<{ ran: true; employees: number; balances: number }> {
    const seed = this.loadSeed();
    const empEntities = seed.employees.map((e) => Object.assign(new EmployeeEntity(), e));
    await this.employees.save(empEntities);

    const balEntities = seed.balances.map((b) =>
      Object.assign(new BalanceEntity(), {
        ...b,
        reservedDays: 0,
        version: 1,
        frozen: 0,
        frozenReason: null,
        lastHcmSyncAt: new Date(),
        lastHcmSyncSource: SyncSource.INITIAL,
      }),
    );
    await this.balances.save(balEntities);

    this.logger.log(`Seeded ${empEntities.length} employees and ${balEntities.length} balances`);
    return { ran: true, employees: empEntities.length, balances: balEntities.length };
  }

  private loadSeed(): SeedShape {
    const path = join(__dirname, 'fixtures', 'seed.json');
    const raw = readFileSync(path, 'utf-8');
    return JSON.parse(raw) as SeedShape;
  }
}
