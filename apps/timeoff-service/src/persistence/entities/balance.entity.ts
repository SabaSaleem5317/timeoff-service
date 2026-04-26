import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';
import { SyncSource } from '@contracts';

@Entity({ name: 'balances' })
@Index('uniq_balances_emp_loc', ['employeeExternalId', 'locationId'], { unique: true })
export class BalanceEntity {
  @PrimaryGeneratedColumn({ type: 'integer' })
  id!: number;

  @Column({ type: 'text', name: 'employee_external_id' })
  employeeExternalId!: string;

  @Column({ type: 'text', name: 'location_id' })
  locationId!: string;

  @Column({ type: 'integer', name: 'accrued_days' })
  accruedDays!: number;

  @Column({ type: 'integer', name: 'reserved_days', default: 0 })
  reservedDays!: number;

  @Column({ type: 'integer', default: 1 })
  version!: number;

  @Column({ type: 'integer', default: 0 })
  frozen!: number; // SQLite booleans as 0/1; surfaced as `boolean` via getters elsewhere.

  @Column({ type: 'text', name: 'frozen_reason', nullable: true })
  frozenReason!: string | null;

  @Column({ type: 'datetime', name: 'last_hcm_sync_at', nullable: true })
  lastHcmSyncAt!: Date | null;

  @Column({ type: 'text', name: 'last_hcm_sync_source', nullable: true })
  lastHcmSyncSource!: SyncSource | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt!: Date;
}
