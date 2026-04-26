import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';
import { SyncStatus, SyncType } from '@contracts';

@Entity({ name: 'sync_audit' })
@Index('uniq_sync_correlation', ['correlationId'], { unique: true, where: 'correlation_id IS NOT NULL' })
export class SyncAuditEntity {
  @PrimaryGeneratedColumn({ type: 'integer' })
  id!: number;

  @Column({ type: 'text', name: 'sync_type' })
  syncType!: SyncType;

  @Column({ type: 'text', name: 'correlation_id', nullable: true })
  correlationId!: string | null;

  @CreateDateColumn({ name: 'started_at' })
  startedAt!: Date;

  @Column({ type: 'datetime', name: 'completed_at', nullable: true })
  completedAt!: Date | null;

  @Column({ type: 'integer', name: 'records_received', default: 0 })
  recordsReceived!: number;

  @Column({ type: 'integer', name: 'records_created', default: 0 })
  recordsCreated!: number;

  @Column({ type: 'integer', name: 'records_updated', default: 0 })
  recordsUpdated!: number;

  @Column({ type: 'integer', name: 'drifts_detected', default: 0 })
  driftsDetected!: number;

  @Column({ type: 'text' })
  status!: SyncStatus;

  @Column({ type: 'text', nullable: true })
  error!: string | null;
}
