import 'reflect-metadata';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ScheduleModule } from '@nestjs/schedule';
import type { AddressInfo } from 'net';

import { AppModule as HcmMockAppModule } from '../../apps/hcm-mock/src/app.module';

import { GlobalExceptionFilter } from '../../apps/timeoff-service/src/common/global-exception.filter';
import { EmployeeEntity } from '../../apps/timeoff-service/src/persistence/entities/employee.entity';
import { BalanceEntity } from '../../apps/timeoff-service/src/persistence/entities/balance.entity';
import { TimeOffRequestEntity } from '../../apps/timeoff-service/src/persistence/entities/time-off-request.entity';
import { OutboxEntity } from '../../apps/timeoff-service/src/persistence/entities/outbox.entity';
import { DriftEventEntity } from '../../apps/timeoff-service/src/persistence/entities/drift-event.entity';
import { SyncAuditEntity } from '../../apps/timeoff-service/src/persistence/entities/sync-audit.entity';

import { EmployeesModule } from '../../apps/timeoff-service/src/employees/employees.module';
import { BalancesModule } from '../../apps/timeoff-service/src/balances/balances.module';
import { TimeOffModule } from '../../apps/timeoff-service/src/time-off/time-off.module';
import { HcmSyncModule } from '../../apps/timeoff-service/src/hcm-sync/hcm-sync.module';
import { AdminModule } from '../../apps/timeoff-service/src/admin/admin.module';
import { HCM_BASE_URL, HCM_REQUEST_TIMEOUT_MS } from '../../apps/timeoff-service/src/hcm-sync/hcm.client';
import { WORKER_AUTO_INTERVAL, OUTBOX_MAX_ATTEMPTS } from '../../apps/timeoff-service/src/hcm-sync/outbox.worker';

const ENTITIES = [
  EmployeeEntity,
  BalanceEntity,
  TimeOffRequestEntity,
  OutboxEntity,
  DriftEventEntity,
  SyncAuditEntity,
];

export interface IntegrationApps {
  timeoff: INestApplication;
  hcm: INestApplication;
  hcmBaseUrl: string;
  timeoffBaseUrl: string;
}

export interface IntegrationOpts {
  hcmTimeoutMs?: number;
  outboxMaxAttempts?: number;
}

/**
 * Stand up both apps over real HTTP on ephemeral ports. Both use in-memory
 * SQLite (well, just timeoff — the mock is in-memory by design). The worker's
 * automatic interval is OFF; tests drive `worker.tick()` manually.
 */
export async function startBothApps(opts: IntegrationOpts = {}): Promise<IntegrationApps> {
  // 1. Start HCM mock first so we know its URL.
  const hcmModule = await Test.createTestingModule({ imports: [HcmMockAppModule] }).compile();
  const hcm = hcmModule.createNestApplication();
  hcm.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  await hcm.init();
  await hcm.listen(0); // ephemeral port
  const hcmAddress = hcm.getHttpServer().address() as AddressInfo;
  const hcmBaseUrl = `http://127.0.0.1:${hcmAddress.port}`;

  // 2. Configure timeoff service to talk to the just-started mock. We use env
  // vars (which HcmClient and OutboxWorker both fall back to) rather than DI
  // overrides because providers added at the test module level don't reach
  // into HcmSyncModule's encapsulated scope.
  const previousEnv = {
    HCM_BASE_URL: process.env.HCM_BASE_URL,
    HCM_REQUEST_TIMEOUT_MS: process.env.HCM_REQUEST_TIMEOUT_MS,
    OUTBOX_WORKER_AUTO: process.env.OUTBOX_WORKER_AUTO,
    OUTBOX_MAX_ATTEMPTS: process.env.OUTBOX_MAX_ATTEMPTS,
  };
  process.env.HCM_BASE_URL = hcmBaseUrl;
  process.env.HCM_REQUEST_TIMEOUT_MS = String(opts.hcmTimeoutMs ?? 5000);
  process.env.OUTBOX_WORKER_AUTO = 'false';
  process.env.OUTBOX_MAX_ATTEMPTS = String(opts.outboxMaxAttempts ?? 3);

  const timeoffModule = await Test.createTestingModule({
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
      EmployeesModule,
      BalancesModule,
      HcmSyncModule,
      TimeOffModule,
      AdminModule,
    ],
  }).compile();
  // Suppress unused warning if these tokens move to module-config in future.
  void HCM_BASE_URL;
  void HCM_REQUEST_TIMEOUT_MS;
  void WORKER_AUTO_INTERVAL;
  void OUTBOX_MAX_ATTEMPTS;
  void previousEnv;

  const timeoff = timeoffModule.createNestApplication();
  timeoff.useGlobalPipes(
    new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
  );
  timeoff.useGlobalFilters(new GlobalExceptionFilter());
  timeoff.setGlobalPrefix('api');
  await timeoff.init();
  await timeoff.listen(0);
  const timeoffAddress = timeoff.getHttpServer().address() as AddressInfo;
  const timeoffBaseUrl = `http://127.0.0.1:${timeoffAddress.port}`;

  return { timeoff, hcm, hcmBaseUrl, timeoffBaseUrl };
}

export async function stopBothApps(apps: IntegrationApps): Promise<void> {
  await apps.timeoff.close();
  await apps.hcm.close();
}
