import { INestApplication } from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { createTestApp } from '../../test-utils/create-test-app';
import { BalanceEntity } from '../persistence/entities/balance.entity';
import { BalancesModule } from './balances.module';
import { BalancesService } from './balances.service';
import { SyncSource } from '@contracts';

describe('BalancesService — concurrency invariant + reservation math', () => {
  let app: INestApplication;
  let balances: BalancesService;
  let repo: Repository<BalanceEntity>;

  beforeEach(async () => {
    app = await createTestApp({ imports: [BalancesModule] });
    balances = app.get(BalancesService);
    repo = app.get<Repository<BalanceEntity>>(getRepositoryToken(BalanceEntity));
  });

  afterEach(async () => {
    await app.close();
  });

  async function seedBalance(opts: {
    employeeId?: string;
    locationId?: string;
    accruedDays: number;
    reservedDays?: number;
    frozen?: boolean;
  }): Promise<BalanceEntity> {
    return repo.save(
      repo.create({
        employeeExternalId: opts.employeeId ?? 'E1',
        locationId: opts.locationId ?? 'US',
        accruedDays: opts.accruedDays,
        reservedDays: opts.reservedDays ?? 0,
        version: 1,
        frozen: opts.frozen ? 1 : 0,
        frozenReason: opts.frozen ? 'test' : null,
        lastHcmSyncAt: new Date(),
        lastHcmSyncSource: SyncSource.INITIAL,
      }),
    );
  }

  describe('reserveAtomic', () => {
    it('B1: reserves when sufficient balance exists', async () => {
      await seedBalance({ accruedDays: 10 });
      const res = await balances.reserveAtomic('E1', 'US', 3);
      expect(res).toEqual({ success: true, newReserved: 3, newAvailable: 7, version: 2 });
    });

    it('B2: reserves at the exact available boundary', async () => {
      await seedBalance({ accruedDays: 5 });
      const res = await balances.reserveAtomic('E1', 'US', 5);
      expect(res).toEqual({ success: true, newReserved: 5, newAvailable: 0, version: 2 });
    });

    it('B3: rejects 1 day over available, no state change', async () => {
      await seedBalance({ accruedDays: 5 });
      const res = await balances.reserveAtomic('E1', 'US', 6);
      expect(res).toEqual({ success: false, reason: 'INSUFFICIENT' });
      const after = await repo.findOneByOrFail({ employeeExternalId: 'E1', locationId: 'US' });
      expect(after.reservedDays).toBe(0);
      expect(after.version).toBe(1);
    });

    it('B9: returns NOT_FOUND when balance row does not exist', async () => {
      const res = await balances.reserveAtomic('E_NOPE', 'US', 1);
      expect(res).toEqual({ success: false, reason: 'NOT_FOUND' });
    });

    it('S9: returns FROZEN when balance is frozen', async () => {
      await seedBalance({ accruedDays: 10, frozen: true });
      const res = await balances.reserveAtomic('E1', 'US', 1);
      expect(res).toEqual({ success: false, reason: 'FROZEN' });
    });

    it('B4: two concurrent reservations totalling more than available — exactly one succeeds', async () => {
      await seedBalance({ accruedDays: 10 });
      const [a, b] = await Promise.all([
        balances.reserveAtomic('E1', 'US', 7),
        balances.reserveAtomic('E1', 'US', 5),
      ]);
      const successes = [a, b].filter((r) => r.success).length;
      const failures = [a, b].filter((r) => !r.success && r.reason === 'INSUFFICIENT').length;
      expect(successes).toBe(1);
      expect(failures).toBe(1);

      const final = await repo.findOneByOrFail({ employeeExternalId: 'E1', locationId: 'US' });
      expect(final.reservedDays === 7 || final.reservedDays === 5).toBe(true);
      expect(final.accruedDays - final.reservedDays).toBeGreaterThanOrEqual(0);
    });

    it('throws on non-positive days', async () => {
      await seedBalance({ accruedDays: 10 });
      await expect(balances.reserveAtomic('E1', 'US', 0)).rejects.toThrow();
      await expect(balances.reserveAtomic('E1', 'US', -1)).rejects.toThrow();
    });

    it('multiple sequential reservations stack correctly', async () => {
      await seedBalance({ accruedDays: 10 });
      const a = await balances.reserveAtomic('E1', 'US', 3);
      const b = await balances.reserveAtomic('E1', 'US', 4);
      expect(a.success && b.success).toBe(true);
      const final = await repo.findOneByOrFail({ employeeExternalId: 'E1', locationId: 'US' });
      expect(final.reservedDays).toBe(7);
      expect(final.accruedDays - final.reservedDays).toBe(3);
    });
  });

  describe('release', () => {
    it('B5: releases reservation when reserved >= days', async () => {
      await seedBalance({ accruedDays: 10, reservedDays: 5 });
      const res = await balances.release('E1', 'US', 3);
      expect(res.success).toBe(true);
      expect(res.newReserved).toBe(2);
    });

    it('refuses to release more than reserved (no negative reserved)', async () => {
      await seedBalance({ accruedDays: 10, reservedDays: 2 });
      const res = await balances.release('E1', 'US', 5);
      expect(res.success).toBe(false);
      const after = await repo.findOneByOrFail({ employeeExternalId: 'E1', locationId: 'US' });
      expect(after.reservedDays).toBe(2);
    });

    it('throws on non-positive days', async () => {
      await seedBalance({ accruedDays: 10, reservedDays: 5 });
      await expect(balances.release('E1', 'US', 0)).rejects.toThrow();
    });
  });

  describe('commitReservation', () => {
    it('B8: decrements both accrued and reserved by exactly days', async () => {
      await seedBalance({ accruedDays: 10, reservedDays: 5 });
      const res = await balances.commitReservation('E1', 'US', 5);
      expect(res.success).toBe(true);
      const after = await repo.findOneByOrFail({ employeeExternalId: 'E1', locationId: 'US' });
      expect(after.accruedDays).toBe(5);
      expect(after.reservedDays).toBe(0);
    });

    it('refuses to commit when reserved < days (would go negative)', async () => {
      await seedBalance({ accruedDays: 10, reservedDays: 2 });
      const res = await balances.commitReservation('E1', 'US', 5);
      expect(res.success).toBe(false);
      const after = await repo.findOneByOrFail({ employeeExternalId: 'E1', locationId: 'US' });
      expect(after.accruedDays).toBe(10);
      expect(after.reservedDays).toBe(2);
    });
  });

  describe('freeze / unfreeze', () => {
    it('freeze marks the row and stores reason', async () => {
      await seedBalance({ accruedDays: 10 });
      await balances.freeze('E1', 'US', 'critical drift');
      const after = await repo.findOneByOrFail({ employeeExternalId: 'E1', locationId: 'US' });
      expect(after.frozen).toBe(1);
      expect(after.frozenReason).toBe('critical drift');
    });

    it('unfreeze succeeds when invariant holds', async () => {
      await seedBalance({ accruedDays: 10, reservedDays: 3, frozen: true });
      await balances.unfreeze('E1', 'US');
      const after = await repo.findOneByOrFail({ employeeExternalId: 'E1', locationId: 'US' });
      expect(after.frozen).toBe(0);
      expect(after.frozenReason).toBeNull();
    });

    it('unfreeze refuses when accrued < reserved (S11)', async () => {
      await seedBalance({ accruedDays: 2, reservedDays: 5, frozen: true });
      await expect(balances.unfreeze('E1', 'US')).rejects.toMatchObject({
        code: 'CANNOT_UNFREEZE_INVARIANT_BROKEN',
      });
    });

    it('unfreeze on missing balance throws BALANCE_NOT_FOUND', async () => {
      await expect(balances.unfreeze('E_NOPE', 'US')).rejects.toMatchObject({
        code: 'BALANCE_NOT_FOUND',
      });
    });
  });

  describe('applySyncObservation', () => {
    it('S5: creates a new balance row when one does not exist', async () => {
      const res = await balances.applySyncObservation('E_NEW', 'US', 12, SyncSource.BATCH);
      expect(res.created).toBe(true);
      const row = await repo.findOneByOrFail({ employeeExternalId: 'E_NEW', locationId: 'US' });
      expect(row.accruedDays).toBe(12);
      expect(row.reservedDays).toBe(0);
    });

    it('S2: anniversary-bonus path — accrued increases, reserved preserved', async () => {
      await seedBalance({ accruedDays: 10, reservedDays: 3 });
      const res = await balances.applySyncObservation('E1', 'US', 15, SyncSource.BATCH);
      expect(res.previousAccrued).toBe(10);
      expect(res.wasFrozen).toBe(false);
      const after = await repo.findOneByOrFail({ employeeExternalId: 'E1', locationId: 'US' });
      expect(after.accruedDays).toBe(15);
      expect(after.reservedDays).toBe(3);
    });

    it('S3: clawback above reserved — accrued decreases, reserved preserved (caller decides freeze)', async () => {
      await seedBalance({ accruedDays: 10, reservedDays: 3 });
      await balances.applySyncObservation('E1', 'US', 5, SyncSource.BATCH);
      const after = await repo.findOneByOrFail({ employeeExternalId: 'E1', locationId: 'US' });
      expect(after.accruedDays).toBe(5);
      expect(after.reservedDays).toBe(3);
      expect(after.frozen).toBe(0); // applySyncObservation no longer freezes inline

      // Caller (e.g. BatchSyncService) decides freeze; here the invariant
      // still holds (5 >= 3), so freezeIfInvariantBroken should not freeze.
      const freezeResult = await balances.freezeIfInvariantBroken('E1', 'US', 'test');
      expect(freezeResult.froze).toBe(false);
    });

    it('S4: clawback below reserved — applySyncObservation does NOT freeze; freezeIfInvariantBroken does', async () => {
      await seedBalance({ accruedDays: 10, reservedDays: 7 });
      await balances.applySyncObservation('E1', 'US', 5, SyncSource.BATCH);
      let after = await repo.findOneByOrFail({ employeeExternalId: 'E1', locationId: 'US' });
      expect(after.accruedDays).toBe(5);
      expect(after.reservedDays).toBe(7);
      // applySyncObservation no longer freezes inline (separation of concerns)
      expect(after.frozen).toBe(0);

      // The caller is responsible for freezing.
      const freezeResult = await balances.freezeIfInvariantBroken(
        'E1',
        'US',
        'HCM batch sync',
      );
      expect(freezeResult.froze).toBe(true);
      after = await repo.findOneByOrFail({ employeeExternalId: 'E1', locationId: 'US' });
      expect(after.frozen).toBe(1);
      expect(after.frozenReason).toMatch(/below reserved=7/);
    });
  });

  describe('freezeIfInvariantBroken', () => {
    it('does not freeze when invariant holds', async () => {
      await seedBalance({ accruedDays: 10, reservedDays: 5 });
      const r = await balances.freezeIfInvariantBroken('E1', 'US', 'test');
      expect(r.froze).toBe(false);
    });

    it('freezes when accrued < reserved', async () => {
      await seedBalance({ accruedDays: 3, reservedDays: 7 });
      const r = await balances.freezeIfInvariantBroken('E1', 'US', 'admin clawback');
      expect(r.froze).toBe(true);
      const after = await repo.findOneByOrFail({ employeeExternalId: 'E1', locationId: 'US' });
      expect(after.frozen).toBe(1);
      expect(after.frozenReason).toMatch(/admin clawback/);
    });

    it('is idempotent on already-frozen rows', async () => {
      await seedBalance({ accruedDays: 3, reservedDays: 7, frozen: true });
      const r = await balances.freezeIfInvariantBroken('E1', 'US', 'second time');
      expect(r.froze).toBe(false); // not newly frozen
    });

    it('returns false for missing balance row', async () => {
      const r = await balances.freezeIfInvariantBroken('E_NOPE', 'US', 'test');
      expect(r.froze).toBe(false);
    });
  });

  describe('reads', () => {
    it('listForEmployee returns derived availableDays', async () => {
      await seedBalance({ employeeId: 'E1', locationId: 'US', accruedDays: 10, reservedDays: 4 });
      await seedBalance({ employeeId: 'E1', locationId: 'UK', accruedDays: 8, reservedDays: 0 });
      const list = await balances.listForEmployee('E1');
      expect(list).toHaveLength(2);
      const us = list.find((b) => b.locationId === 'US');
      expect(us?.availableDays).toBe(6);
    });

    it('getOrThrow throws BALANCE_NOT_FOUND for missing row', async () => {
      await expect(balances.getOrThrow('E_NOPE', 'US')).rejects.toMatchObject({
        code: 'BALANCE_NOT_FOUND',
      });
    });

    it('findOptional returns null for missing row', async () => {
      const r = await balances.findOptional('E_NOPE', 'US');
      expect(r).toBeNull();
    });
  });
});
