import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';
import { DriftDetectionSource, DriftSeverity, DriftStatus } from '@contracts';

@Entity({ name: 'drift_events' })
@Index('idx_drift_status', ['status'])
@Index('idx_drift_emp_loc', ['employeeExternalId', 'locationId'])
export class DriftEventEntity {
  @PrimaryGeneratedColumn({ type: 'integer' })
  id!: number;

  @Column({ type: 'text', name: 'employee_external_id' })
  employeeExternalId!: string;

  @Column({ type: 'text', name: 'location_id' })
  locationId!: string;

  @Column({ type: 'text', name: 'detection_source' })
  detectionSource!: DriftDetectionSource;

  @Column({ type: 'integer', name: 'expected_accrued' })
  expectedAccrued!: number;

  @Column({ type: 'integer', name: 'observed_accrued' })
  observedAccrued!: number;

  @Column({ type: 'integer', name: 'reserved_at_detection' })
  reservedAtDetection!: number;

  @Column({ type: 'text' })
  severity!: DriftSeverity;

  @Column({ type: 'text' })
  status!: DriftStatus;

  @Column({ type: 'integer', name: 'related_outbox_id', nullable: true })
  relatedOutboxId!: number | null;

  @Column({ type: 'text', name: 'related_request_id', nullable: true })
  relatedRequestId!: string | null;

  @Column({ type: 'text', nullable: true })
  notes!: string | null;

  @CreateDateColumn({ name: 'detected_at' })
  detectedAt!: Date;

  @Column({ type: 'datetime', name: 'resolved_at', nullable: true })
  resolvedAt!: Date | null;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt!: Date;
}
