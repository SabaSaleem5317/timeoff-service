import { Module, Global } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { EmployeeEntity } from './entities/employee.entity';
import { BalanceEntity } from './entities/balance.entity';
import { TimeOffRequestEntity } from './entities/time-off-request.entity';
import { OutboxEntity } from './entities/outbox.entity';
import { DriftEventEntity } from './entities/drift-event.entity';
import { SyncAuditEntity } from './entities/sync-audit.entity';

const ENTITIES = [
  EmployeeEntity,
  BalanceEntity,
  TimeOffRequestEntity,
  OutboxEntity,
  DriftEventEntity,
  SyncAuditEntity,
];

/**
 * SQLite persistence. `synchronize: true` is acceptable for this exercise
 * (no migrations) and is documented as a scope limit in the TRD/README.
 *
 * The DB path is configurable via DB_PATH; tests inject `:memory:`.
 */
@Global()
@Module({
  imports: [
    TypeOrmModule.forRoot({
      type: 'better-sqlite3',
      database: process.env.DB_PATH ?? './data/timeoff.sqlite',
      entities: ENTITIES,
      synchronize: true,
      logging: process.env.DB_LOG === 'true' ? ['error', 'warn'] : ['error'],
    }),
    TypeOrmModule.forFeature(ENTITIES),
  ],
  exports: [TypeOrmModule],
})
export class PersistenceModule {}
