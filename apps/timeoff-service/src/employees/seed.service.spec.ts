import { INestApplication } from '@nestjs/common';
import { createTestApp } from '../../test-utils/create-test-app';
import { EmployeesModule } from './employees.module';
import { SeedService } from './seed.service';
import { EmployeesService } from './employees.service';

describe('SeedService', () => {
  let app: INestApplication;
  let seed: SeedService;
  let employees: EmployeesService;

  beforeEach(async () => {
    process.env.SKIP_SEED = 'true';
    app = await createTestApp({ imports: [EmployeesModule] });
    seed = app.get(SeedService);
    employees = app.get(EmployeesService);
  });

  afterEach(async () => {
    await app.close();
    delete process.env.SKIP_SEED;
  });

  it('runIfEmpty seeds when DB is empty', async () => {
    const result = await seed.runIfEmpty();
    expect(result.ran).toBe(true);
    expect(result.employees).toBeGreaterThan(0);
    expect(result.balances).toBeGreaterThan(0);
  });

  it('runIfEmpty is idempotent — second call is a no-op', async () => {
    await seed.runIfEmpty();
    const second = await seed.runIfEmpty();
    expect(second.ran).toBe(false);
  });

  it('seeds employees that EmployeesService can resolve', async () => {
    await seed.runIfEmpty();
    const e = await employees.getOrThrow('E001');
    expect(e.name).toBe('Alice Carter');
    expect(e.managerExternalId).toBe('M001');
  });

  it('seeds the manager relationship correctly', async () => {
    await seed.runIfEmpty();
    await expect(employees.assertManagerOf('M001', 'E001')).resolves.toBeUndefined();
  });

  it('rejects assertManagerOf for the wrong manager', async () => {
    await seed.runIfEmpty();
    await expect(employees.assertManagerOf('M002', 'E001')).rejects.toMatchObject({
      code: 'NOT_AUTHORIZED_MANAGER',
    });
  });

  it('throws EMPLOYEE_NOT_FOUND for unknown employee', async () => {
    await seed.runIfEmpty();
    await expect(employees.getOrThrow('E_NOPE')).rejects.toMatchObject({ code: 'EMPLOYEE_NOT_FOUND' });
  });
});
