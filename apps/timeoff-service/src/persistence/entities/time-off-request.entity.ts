import { Column, CreateDateColumn, Entity, Index, PrimaryColumn, UpdateDateColumn } from 'typeorm';
import { RequestStatus } from '@contracts';

@Entity({ name: 'time_off_requests' })
@Index('idx_requests_emp_status', ['employeeExternalId', 'status'])
// Idempotency keys are scoped per-employee: two different employees may use the
// same client-side key without conflict. Composite UNIQUE matches the lookup
// in TimeOffService.submit().
@Index('uniq_requests_emp_idempotency', ['employeeExternalId', 'idempotencyKey'], {
  unique: true,
  where: 'idempotency_key IS NOT NULL',
})
export class TimeOffRequestEntity {
  @PrimaryColumn({ type: 'text' })
  id!: string;

  @Column({ type: 'text', name: 'employee_external_id' })
  employeeExternalId!: string;

  @Column({ type: 'text', name: 'location_id' })
  locationId!: string;

  @Column({ type: 'text', name: 'start_date' })
  startDate!: string;

  @Column({ type: 'text', name: 'end_date' })
  endDate!: string;

  @Column({ type: 'integer' })
  days!: number;

  @Column({ type: 'text' })
  status!: RequestStatus;

  @Column({ type: 'text', name: 'idempotency_key', nullable: true })
  idempotencyKey!: string | null;

  @Column({ type: 'text', name: 'manager_external_id', nullable: true })
  managerExternalId!: string | null;

  @Column({ type: 'text', name: 'decision_reason', nullable: true })
  decisionReason!: string | null;

  @Column({ type: 'datetime', name: 'decided_at', nullable: true })
  decidedAt!: Date | null;

  @Column({ type: 'text', nullable: true })
  reason!: string | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt!: Date;
}
