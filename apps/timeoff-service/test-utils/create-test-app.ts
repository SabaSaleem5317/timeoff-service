import 'reflect-metadata';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModuleBuilder } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ScheduleModule } from '@nestjs/schedule';
import { GlobalExceptionFilter } from '../src/common/global-exception.filter';

import { EmployeeEntity } from '../src/persistence/entities/employee.entity';
import { BalanceEntity } from '../src/persistence/entities/balance.entity';
import { TimeOffRequestEntity } from '../src/persistence/entities/time-off-request.entity';
import { OutboxEntity } from '../src/persistence/entities/outbox.entity';
import { DriftEventEntity } from '../src/persistence/entities/drift-event.entity';
import { SyncAuditEntity } from '../src/persistence/entities/sync-audit.entity';

const ENTITIES = [
  EmployeeEntity,
  BalanceEntity,
  TimeOffRequestEntity,
  OutboxEntity,
  DriftEventEntity,
  SyncAuditEntity,
];

export interface TestAppOptions {
  /** Modules under test (excluding persistence, which is provided here). */
  imports: NonNullable<Parameters<typeof Test.createTestingModule>[0]>['imports'];
  providers?: NonNullable<Parameters<typeof Test.createTestingModule>[0]>['providers'];
  controllers?: NonNullable<Parameters<typeof Test.createTestingModule>[0]>['controllers'];
  customise?: (builder: TestingModuleBuilder) => TestingModuleBuilder;
}

/**
 * Builds a NestJS test app with an in-memory SQLite. The persistence stack is
 * real (TypeORM, real entities, real queries) — only HTTP boundaries to
 * external HCM are mocked at the per-test level.
 */
export async function createTestApp(opts: TestAppOptions): Promise<INestApplication> {
  let builder = Test.createTestingModule({
    imports: [
      ScheduleModule.forRoot(),
      TypeOrmModule.forRoot({
        type: 'better-sqlite3',
        database: ':memory:',
        entities: ENTITIES,
        synchronize: true,
        logging: false,
      }),
      TypeOrmModule.forFeature(ENTITIES),
      ...(opts.imports ?? []),
    ],
    providers: opts.providers ?? [],
    controllers: opts.controllers ?? [],
  });

  if (opts.customise) {
    builder = opts.customise(builder);
  }

  const moduleRef = await builder.compile();
  const app = moduleRef.createNestApplication();
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    }),
  );
  app.useGlobalFilters(new GlobalExceptionFilter());
  app.setGlobalPrefix('api');
  await app.init();
  return app;
}
