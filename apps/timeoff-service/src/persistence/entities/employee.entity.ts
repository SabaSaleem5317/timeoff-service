import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

@Entity({ name: 'employees' })
@Index('uniq_employees_external_id', ['externalId'], { unique: true })
export class EmployeeEntity {
  @PrimaryGeneratedColumn({ type: 'integer' })
  id!: number;

  @Column({ type: 'text', name: 'external_id' })
  externalId!: string;

  @Column({ type: 'text' })
  name!: string;

  @Column({ type: 'text' })
  email!: string;

  @Column({ type: 'text', name: 'manager_external_id', nullable: true })
  managerExternalId!: string | null;

  @Column({ type: 'text', name: 'home_location_id' })
  homeLocationId!: string;

  @Column({ type: 'text', name: 'hire_date' })
  hireDate!: string;

  @CreateDateColumn({ name: 'created_at' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt!: Date;
}
