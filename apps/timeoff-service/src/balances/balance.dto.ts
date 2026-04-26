import { SyncSource } from '@contracts';

export interface BalanceView {
  employeeId: string;
  locationId: string;
  accruedDays: number;
  reservedDays: number;
  availableDays: number;
  frozen: boolean;
  frozenReason: string | null;
  lastSyncedAt: string | null;
  lastSyncSource: SyncSource | null;
  version: number;
}
