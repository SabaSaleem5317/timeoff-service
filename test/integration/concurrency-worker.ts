/**
 * Worker-thread script for the concurrency stress test.
 * Receives a SQLite file path + reservation parameters, opens its OWN
 * connection, calls the conditional-UPDATE reservation, posts the result
 * back to the parent.
 *
 * Each worker is a separate Node thread with a separate sqlite handle,
 * which is the only way to get genuinely-parallel writes against the same
 * SQLite file (better-sqlite3 is sync and serialises within a process).
 */
import { parentPort, workerData } from 'worker_threads';
import Database from 'better-sqlite3';

interface WorkerInput {
  dbPath: string;
  employeeId: string;
  locationId: string;
  days: number;
  workerId: number;
}

const input = workerData as WorkerInput;

const db = new Database(input.dbPath, { fileMustExist: true });
// Use immediate transaction mode so we don't deadlock on contention.
db.pragma('busy_timeout = 5000');

const stmt = db.prepare(
  `UPDATE balances
   SET reserved_days = reserved_days + ?,
       version = version + 1,
       updated_at = CURRENT_TIMESTAMP
   WHERE employee_external_id = ?
     AND location_id = ?
     AND frozen = 0
     AND (accrued_days - reserved_days) >= ?`,
);

let success = false;
let error: string | null = null;
try {
  const result = stmt.run(input.days, input.employeeId, input.locationId, input.days);
  success = result.changes > 0;
} catch (e) {
  error = e instanceof Error ? e.message : String(e);
}

db.close();
parentPort?.postMessage({ workerId: input.workerId, success, error });
