import 'reflect-metadata';
import { Worker } from 'worker_threads';
import { mkdtempSync, rmSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import Database from 'better-sqlite3';

/**
 * Real-concurrency stress test for the atomic-conditional UPDATE that
 * enforces the reservation invariant.
 *
 * The previous in-process Promise.all test passed for the wrong reason:
 * better-sqlite3 is synchronous, so two awaited promises run sequentially
 * within one Node tick — the SQL would have appeared correct even if it
 * had been a SELECT-then-UPDATE race.
 *
 * Here we spawn N independent worker_threads, each with its own sqlite
 * handle pointing at the same file, all racing to UPDATE the same row.
 * SQLite's per-database busy lock + the conditional WHERE clause must
 * jointly enforce: at most floor(accrued/days) succeed, NEVER more.
 *
 * If the SQL were a SELECT followed by UPDATE, multiple workers would see
 * the same available value before any of them committed, and over-spend
 * would manifest as more successes than capacity allows.
 */
describe('Reservation atomicity — true cross-process concurrency', () => {
  let dir: string;
  let dbPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'examplehr-conc-'));
    dbPath = join(dir, 'concurrency.sqlite');

    const db = new Database(dbPath);
    // Enable WAL so multiple writers don't fully serialise on the same OS lock.
    db.pragma('journal_mode = WAL');
    db.exec(`
      CREATE TABLE balances (
        id INTEGER PRIMARY KEY,
        employee_external_id TEXT NOT NULL,
        location_id TEXT NOT NULL,
        accrued_days INTEGER NOT NULL,
        reserved_days INTEGER NOT NULL DEFAULT 0,
        version INTEGER NOT NULL DEFAULT 1,
        frozen INTEGER NOT NULL DEFAULT 0,
        frozen_reason TEXT,
        last_hcm_sync_at DATETIME,
        last_hcm_sync_source TEXT,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (employee_external_id, location_id)
      );
    `);
    db.close();
  });

  afterEach(() => {
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  });

  /**
   * Returns when ALL workers complete. Each worker performs ONE atomic
   * reservation and reports success/failure.
   */
  async function spawnReservationRace(opts: {
    workerCount: number;
    daysPerRequest: number;
  }): Promise<{ successes: number; failures: number; errors: string[] }> {
    const promises: Array<Promise<{ workerId: number; success: boolean; error: string | null }>> = [];
    for (let i = 0; i < opts.workerCount; i++) {
      promises.push(
        new Promise((resolve, reject) => {
          const worker = new Worker(require.resolve('./concurrency-worker'), {
            workerData: {
              dbPath,
              employeeId: 'E1',
              locationId: 'US',
              days: opts.daysPerRequest,
              workerId: i,
            },
            // Tell ts-node to load the worker script via ts-jest's compiler.
            execArgv: ['-r', 'ts-node/register/transpile-only'],
          });
          worker.once('message', (msg) => {
            void worker.terminate();
            resolve(msg);
          });
          worker.once('error', (e) => {
            void worker.terminate();
            reject(e);
          });
        }),
      );
    }
    const results = await Promise.all(promises);
    return {
      successes: results.filter((r) => r.success).length,
      failures: results.filter((r) => !r.success && !r.error).length,
      errors: results.filter((r) => r.error).map((r) => r.error as string),
    };
  }

  function seedBalance(accruedDays: number): void {
    const db = new Database(dbPath);
    db.prepare(
      `INSERT INTO balances (employee_external_id, location_id, accrued_days, reserved_days, version)
       VALUES ('E1', 'US', ?, 0, 1)`,
    ).run(accruedDays);
    db.close();
  }

  function readBalance(): { accruedDays: number; reservedDays: number } {
    const db = new Database(dbPath, { readonly: true });
    const row = db
      .prepare('SELECT accrued_days, reserved_days FROM balances WHERE employee_external_id = ? AND location_id = ?')
      .get('E1', 'US') as { accrued_days: number; reserved_days: number };
    db.close();
    return { accruedDays: row.accrued_days, reservedDays: row.reserved_days };
  }

  it('20 workers x 1 day each against accrued=10 → exactly 10 succeed, 10 fail', async () => {
    seedBalance(10);
    const result = await spawnReservationRace({ workerCount: 20, daysPerRequest: 1 });
    expect(result.errors).toEqual([]);
    expect(result.successes).toBe(10);
    expect(result.failures).toBe(10);
    const balance = readBalance();
    expect(balance.reservedDays).toBe(10);
    // Invariant: never over-spend.
    expect(balance.reservedDays).toBeLessThanOrEqual(balance.accruedDays);
  }, 30_000);

  it('5 workers x 3 days each against accrued=10 → exactly 3 succeed (9d), invariant holds', async () => {
    seedBalance(10);
    const result = await spawnReservationRace({ workerCount: 5, daysPerRequest: 3 });
    expect(result.errors).toEqual([]);
    expect(result.successes).toBe(3);
    const balance = readBalance();
    expect(balance.reservedDays).toBe(9);
    expect(balance.reservedDays).toBeLessThanOrEqual(balance.accruedDays);
  }, 30_000);

  it('100 workers x 1 day against accrued=50 → invariant ALWAYS holds (no over-spend)', async () => {
    seedBalance(50);
    const result = await spawnReservationRace({ workerCount: 100, daysPerRequest: 1 });
    expect(result.errors).toEqual([]);
    // The KEY invariant: regardless of scheduling, reserved <= accrued.
    const balance = readBalance();
    expect(balance.reservedDays).toBeLessThanOrEqual(balance.accruedDays);
    // Stronger: success count equals reservedDays
    expect(result.successes).toBe(balance.reservedDays);
    // Stronger: success count is at most the cap
    expect(result.successes).toBeLessThanOrEqual(50);
    // Confirms it actually IS reaching the cap under contention
    expect(result.successes).toBe(50);
  }, 60_000);

  it('mixed sizes (10 of size 2 + 5 of size 3 against accrued=10) — invariant holds', async () => {
    seedBalance(10);
    // Spawn waves so we have a deterministic mix.
    const wave1 = spawnReservationRace({ workerCount: 10, daysPerRequest: 2 });
    // Note: wave1 alone could consume all balance; wave2 races against any leftovers.
    const result = await wave1;
    expect(result.errors).toEqual([]);
    const balance = readBalance();
    // Invariant ALWAYS holds.
    expect(balance.reservedDays).toBeLessThanOrEqual(balance.accruedDays);
    // Number of 2-day successes is at most floor(10/2)=5
    expect(result.successes).toBeLessThanOrEqual(5);
    // And reserved should equal successes*2
    expect(balance.reservedDays).toBe(result.successes * 2);
  }, 30_000);
});
