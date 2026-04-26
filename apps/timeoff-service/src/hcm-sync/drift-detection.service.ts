import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, In, Repository } from 'typeorm';
import { DriftDetectionSource, DriftSeverity, DriftStatus, ErrorCode } from '@contracts';
import { DriftEventEntity } from '../persistence/entities/drift-event.entity';
import { BusinessError } from '../common/business-error';

export interface RaiseDriftInput {
  employeeId: string;
  locationId: string;
  source: DriftDetectionSource;
  expectedAccrued: number;
  observedAccrued: number;
  reservedAtDetection: number;
  severity: DriftSeverity;
  relatedOutboxId?: number;
  relatedRequestId?: string;
  notes?: string;
}

@Injectable()
export class DriftDetectionService {
  private readonly logger = new Logger(DriftDetectionService.name);

  constructor(
    @InjectRepository(DriftEventEntity) private readonly repo: Repository<DriftEventEntity>,
  ) {}

  async raise(input: RaiseDriftInput, em?: EntityManager): Promise<DriftEventEntity> {
    const repo = em ? em.getRepository(DriftEventEntity) : this.repo;
    const row = repo.create({
      employeeExternalId: input.employeeId,
      locationId: input.locationId,
      detectionSource: input.source,
      expectedAccrued: input.expectedAccrued,
      observedAccrued: input.observedAccrued,
      reservedAtDetection: input.reservedAtDetection,
      severity: input.severity,
      status: DriftStatus.OPEN,
      relatedOutboxId: input.relatedOutboxId ?? null,
      relatedRequestId: input.relatedRequestId ?? null,
      notes: input.notes ?? null,
      resolvedAt: null,
    });
    const saved = await repo.save(row);
    this.logger.warn(
      `Drift ${input.severity} for ${input.employeeId}/${input.locationId}: expected=${input.expectedAccrued} observed=${input.observedAccrued} source=${input.source}`,
    );
    return saved;
  }

  async list(statuses?: DriftStatus[]): Promise<DriftEventEntity[]> {
    if (statuses && statuses.length > 0) {
      return this.repo.find({ where: { status: In(statuses) }, order: { detectedAt: 'DESC' } });
    }
    return this.repo.find({ order: { detectedAt: 'DESC' } });
  }

  async findById(id: number): Promise<DriftEventEntity | null> {
    return this.repo.findOneBy({ id });
  }

  async setStatus(id: number, status: DriftStatus, notes?: string): Promise<DriftEventEntity> {
    const existing = await this.repo.findOneBy({ id });
    if (!existing) {
      throw BusinessError.notFound(ErrorCode.DRIFT_NOT_FOUND, `Drift event ${id} not found`);
    }
    existing.status = status;
    if (notes) {
      existing.notes = notes;
    }
    if (status === DriftStatus.RESOLVED) {
      existing.resolvedAt = new Date();
    }
    return this.repo.save(existing);
  }
}
