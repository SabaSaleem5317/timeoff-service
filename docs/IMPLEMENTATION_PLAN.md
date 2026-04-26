# Implementation Plan
## ExampleHR — Time-Off Microservice

**Status:** Draft for review
**References:** `docs/TRD.md`

This plan breaks the build into **nine ordered stages**, each producing testable output. Each stage lists: what gets built, which app it touches (`[MAIN]` = timeoff-service, `[MOCK]` = hcm-mock, `[SHARED]` = libs/contracts), what tests are written alongside, and any implementation-time decisions that aren't pinned down in the TRD.

Tests are written **in the same stage as the code they cover**, not in a final "write all tests" phase. Coverage is monitored from Stage 4 onward.

---

## Stage 0 — Workspace scaffolding
**What:** Create the monorepo structure, tooling, and script entrypoints.

**Tasks:**
1. Initialize a Nest CLI monorepo workspace: `nest new --strict` at the repo root, then `nest generate app timeoff-service` and `nest generate app hcm-mock`. This yields the `/apps` structure automatically. (Alternative: plain `npm init` + two independent Nest apps — evaluated at implementation time. Nest CLI monorepo is preferred because it gives a unified `tsconfig` and shared libs out of the box.)
2. Configure TypeScript strict mode: `strict: true`, `noUncheckedIndexedAccess: true`, `exactOptionalPropertyTypes: true`. No `any`. No `@ts-ignore`.
3. ESLint + Prettier configured; one shared config at root.
4. Jest configured for each app with separate `jest.config.ts`. Root-level `test:cov` aggregates.
5. Add root `package.json` scripts:
   - `start:timeoff` — runs main service on port 3000
   - `start:hcm-mock` — runs mock on port 3100
   - `start:all` — runs both concurrently (via `concurrently`)
   - `test` — run unit + service tests
   - `test:integration` — boot both apps and run integration suite
   - `test:cov` — coverage with thresholds, fails if below target
6. Root `README.md` skeleton with placeholders for "How to run" and "How to test."

**[MAIN] [MOCK]**
**Testable?** Not directly — but tooling validated by running `npm run test` (empty suite passes) and both `start:*` commands (empty Nest apps boot).

**Design decisions at impl time:**
- Nest CLI monorepo vs two separate apps. Default: monorepo for shared `libs/contracts` ergonomics.
- TypeORM vs Prisma vs Drizzle for SQLite. Default: **TypeORM** — Nest's first-class integration, well-documented, doesn't require a separate schema compile step, explicit entities fit the TRD's data model 1:1.

---

## Stage 1 — Shared contracts
**What:** Types and DTOs shared between the two apps.

**Tasks:**
1. Create `libs/contracts/src/`:
   - `enums.ts`: `RequestStatus`, `OutboxStatus`, `DriftSeverity`, `DriftStatus`, `SyncStatus`, `HcmFaultMode`
   - `hcm-api.dto.ts`: `HcmDeductRequest`, `HcmDeductResponse`, `HcmBalanceResponse`, `HcmBatchPayload`, `HcmBatchEntry`
   - `errors.ts`: error codes enum (`INSUFFICIENT_BALANCE`, `BALANCE_FROZEN`, `OVERLAPPING_REQUEST`, `IDEMPOTENCY_KEY_CONFLICT`, `HCM_SILENT_FAILURE_DETECTED`, etc.) and the uniform error envelope type
2. Add `class-validator` decorators to the DTOs so Nest's `ValidationPipe` can validate incoming bodies consistently on both apps.

**[SHARED]**
**Testable?** Unit tests for any derived types or validators (e.g., date-range validator).

**Design decisions at impl time:**
- Whether to express enums as TypeScript string enums or const unions. Default: **string enums** — better ergonomics with TypeORM column types.

---

## Stage 2 — HCM Mock server
**What:** A fully functional mock HCM on port 3100. Built before the main service integration so we have something to integrate against from the start.

**Tasks:**
1. In-memory `Map<"{emp}:{loc}", BalanceRecord>` as state, where `BalanceRecord = { accruedDays, updatedAt }`.
2. Idempotency store: `Map<idempotencyKey, { status, body }>`. Every `deduct` stores its first response keyed by header.
3. **Emulated HCM endpoints:**
   - `GET /hcm/v1/balances/:emp/:loc` → 200 with current balance, or 404.
   - `POST /hcm/v1/balances/:emp/:loc/deduct` with `Idempotency-Key` header and `{ days }` body → 200 with updated balance, or 400 (invalid payload / missing key), or 409 (insufficient balance per HCM's own view).
4. **Fault-injection admin endpoints** (under `/_mock/fault/`):
   - `silent-success` — next N deducts return 200 but don't persist. Implemented as a counter in state.
   - `http-error` — next N calls return a specified status code.
   - `slow` — next N calls delay by `delayMs` via a sleep.
   - `network-drop` — next N calls hang indefinitely (for timeout tests; use a Promise that resolves after a very long time, so tests can abort via timeout).
   - `clear` — reset fault counters.
5. **Scenario admin endpoints** (under `/_mock/`):
   - `POST /_mock/balances/:emp/:loc` — set balance (seeding).
   - `POST /_mock/anniversary/:emp` `{ bonusDays, locationId? }` — grant bonus.
   - `POST /_mock/admin-correction/:emp/:loc` `{ accruedDays }` — simulate admin clawback.
   - `POST /_mock/batch/push` `{ targetUrl }` — POST current corpus to target URL (default: our `/api/hcm/batch`).
   - `POST /_mock/reset` — clear all state.
6. Tests for the mock itself (it's test infrastructure, but must be correct):
   - Idempotency replay returns same response without mutation
   - Silent-success mode: 200 returned, state unchanged, and counter decremented
   - Batch push correctly POSTs the full corpus to the target

**[MOCK]**
**Testable?** Yes — unit + service-level tests for the mock. Integration with main service comes later, but the mock should be independently verified to behave as documented.

**Design decisions at impl time:**
- Scope-matching for fault injection: global vs per-employee. Default: global counter is enough for a take-home; per-employee scope added only if a specific test requires it.
- Whether to persist mock state across restarts. Default: **no, in-memory only**. Tests control lifecycle.

---

## Stage 3 — Main service foundations
**What:** Nest app skeleton, persistence, entities, seeding.

**Tasks:**
1. Configure TypeORM with `better-sqlite3` driver (faster and simpler than `sqlite3` for this use case). DB file path is configurable; tests use `:memory:`.
2. Create entities per TRD §4.2:
   - `EmployeeEntity`, `BalanceEntity`, `TimeOffRequestEntity`, `OutboxEntity`, `DriftEventEntity`, `SyncAuditEntity`
   - Use TypeORM column types that map cleanly to SQLite (TEXT for ISO dates, INTEGER for integers).
3. Add indexes as specified in TRD (`(employee_external_id, status)` on requests; UNIQUE on balance composite and outbox `idempotency_key`).
4. `PersistenceModule` exports a configured `TypeOrmModule.forRoot` with `synchronize: true` for dev and test (migrations are overkill for a take-home; noted as a scope limit in README).
5. Seed script: reads a `fixtures/seed.json` file (committed to repo) with 3-5 employees, 2-3 managers, 2-3 locations. Creates employees at boot if DB is empty.
6. `HealthModule` with a single `GET /health` returning `{ status: 'ok' }`.

**[MAIN]**
**Testable?** Yes — entity persistence tests (save + load round-trip); seed script idempotency test.

**Design decisions at impl time:**
- `better-sqlite3` vs `sqlite3`. Default: better-sqlite3 (synchronous, simpler, widely used with NestJS).
- Whether to use TypeORM's `synchronize` or write a migration. Default: synchronize for this exercise; migrations are out of scope.

---

## Stage 4 — Balance core + submission flow
**What:** The atomic reservation logic and the `POST /time-off` endpoint. This is the heart of the correctness story.

**Tasks:**
1. `BalancesModule`:
   - `BalanceService.reserveAtomic(emp, loc, days)` → uses the conditional UPDATE from TRD §7.1. Returns `{ success: true, newReserved, newAvailable }` or `{ success: false, reason: 'INSUFFICIENT' | 'FROZEN' | 'NOT_FOUND' }`.
   - `BalanceService.releaseReservation(emp, loc, days)` → the inverse.
   - `BalanceService.getBalance(emp, loc)` → returns full balance projection with derived `availableDays`.
   - `BalanceService.freeze(emp, loc, reason)` / `unfreeze(emp, loc)` — used by batch sync later.
2. `TimeOffModule`:
   - `TimeOffService.submit(...)`: validation, overlap check, idempotency lookup, reservation call, request insertion. All in one transaction via TypeORM's `dataSource.transaction()`.
   - `TimeOffController`:
     - `GET /api/employees/:id/balances`
     - `GET /api/employees/:id/balances/:loc`
     - `POST /api/employees/:id/time-off`
     - `GET /api/employees/:id/time-off`
     - `GET /api/employees/:id/time-off/:requestId`
3. Validators: date range (`start <= end`, not in past, max 60 days).
4. Overlap-check helper: a query that looks for existing requests with `status IN ('PENDING_APPROVAL', 'APPROVED')` whose date range intersects the new one.
5. Error envelope middleware: global filter that converts thrown `BusinessError` into the uniform error envelope.

**Tests written in this stage (see TRD §10.2):**
- B1-B9 (balance/reservation cases)
- A5-A8 (validation cases)
- H9, H10 (idempotency on submission)
- Plus: unit tests for date validator and overlap helper.

**[MAIN]**
**Testable?** Yes, heavily. This stage alone produces ~15 service-level tests.

**Design decisions at impl time:**
- Overlap definition: "any day in common" vs "strict overlap." Default: any day in common (`start1 <= end2 AND start2 <= end1`), matching user intuition.
- Whether `availableDays` is computed in the repository or the service. Default: service layer, entity stays flat.

---

## Stage 5 — Manager flows + employee cancel
**What:** The approval side of the lifecycle, excluding HCM integration (that's Stage 6).

**Tasks:**
1. `TimeOffService.approve(requestId, managerId)`:
   - Load request, verify `PENDING_APPROVAL`.
   - Load employee, verify manager relationship.
   - Verify balance not frozen.
   - In one transaction: mark request APPROVED, insert outbox row with `status = PENDING`, `idempotency_key = request.id`.
   - **The outbox insert happens here even though the worker (Stage 6) isn't built yet.** This keeps the approve flow complete; outbox rows simply sit there until the worker exists.
2. `TimeOffService.reject(requestId, managerId, reason)`: mark REJECTED, release reservation. No outbox.
3. `TimeOffService.cancelByEmployee(requestId, employeeId)`: same pattern as reject but employee-initiated.
4. `ManagerController`:
   - `GET /api/managers/:id/queue`
   - `POST /api/time-off/:id/approve`
   - `POST /api/time-off/:id/reject`
   - `POST /api/employees/:id/time-off/:requestId/cancel`

**Tests:**
- A1 (non-manager approval → 403)
- A2, A3, A4 (state-machine enforcement)
- B5, B6, B7 (release on reject/cancel; reservation preserved on approve)
- S9, S10 (approve/submit while frozen — freeze itself isn't wired yet but a test can force `frozen = true` directly and assert the guard)

**[MAIN]**
**Testable?** Yes.

**Design decisions at impl time:**
- Where the authorization check lives (guard vs service). Default: service, because it's tied to data (manager relationship comes from the employee row). Guards are overkill without real auth.

---

## Stage 6 — HCM client + outbox worker
**What:** The async sync path. This is where the outbox gets drained and HCM gets called.

**Tasks:**
1. `HcmClient` (in `HcmSyncModule`):
   - HTTP client wrapped around `@nestjs/axios` (or `undici` directly).
   - `deduct(emp, loc, days, idempotencyKey)` → typed response with discriminated `{ ok: true, response } | { ok: false, kind: 'PERMANENT' | 'RETRYABLE', status, body }`.
   - `getBalance(emp, loc)` → for realtime read and verify.
   - Configurable base URL (points to `hcm-mock` in tests and local dev).
   - Configurable timeout (default 5s).
2. `OutboxService`:
   - `enqueue(...)` called from approve flow.
   - `selectBatch(limit)` — the worker's query: `WHERE status IN ('PENDING', 'FAILED_RETRYABLE') AND next_attempt_at <= now`.
   - `markInFlight(id, prevStatus)` — conditional update, returns rows-affected so we can detect double-pick.
   - `recordSuccess(id, response)` / `recordRetryable(id, error)` / `recordPermanent(id, error)` — each also updates the related request and balance as specified in TRD §7.5.
3. `OutboxWorker`: a `@Interval(2000)` (configurable) provider that calls `processOne` for each row returned by `selectBatch`. Each row processed in its own transaction. Backoff computed as `min(2^attempts * 1000, 60000)` with ±20% jitter.
4. `MAX_ATTEMPTS` = 5 (configurable via env var).

**Tests (integration — this is where the mock HCM starts getting exercised):**
- H1 (HCM 200 → request CONFIRMED, balance decrements correctly)
- H2, H3 (500 → retry → success)
- H4 (HCM 400 → FAILED_PERMANENT, reservation released)
- H5 (timeout → FAILED_RETRYABLE)
- H6 (max retries → FAILED_PERMANENT, drift event WARN)
- H8 (idempotency: retry uses same key, mock dedupes)

Integration harness: spin up both apps on ephemeral ports, configure `HCM_BASE_URL` to the mock, use mock's `/_mock/fault/*` to deterministically produce each scenario.

**[MAIN] calls [MOCK]**
**Testable?** Yes — this is where integration tests begin in earnest.

**Design decisions at impl time:**
- Worker polling interval in tests: too long slows tests, too short thrashes. Default: 200ms in tests, 2000ms in prod. Alternatively, expose a `worker.tick()` method for tests to drive manually — **this is preferred** because it makes tests deterministic. Worker's `@Interval` is disabled in test config; tests call `tick()` explicitly.
- Retryable vs permanent classification: 4xx (except 408, 429) → permanent; 408, 429, 5xx, network errors → retryable. Documented in code comment.

---

## Stage 7 — Batch sync + drift detection
**What:** The HCM-initiated corpus push and the drift-detection logic that keeps the two systems honest.

**Tasks:**
1. `BatchSyncController`: `POST /api/hcm/batch`.
2. `BatchSyncService.ingest(payload)`:
   - Idempotency: if `sync_audit` row exists for this `correlationId` with `status = SUCCESS`, return the summary and skip.
   - Otherwise, insert `sync_audit` row (IN_PROGRESS).
   - For each balance entry, in its own transaction: the reconciliation logic from TRD §7.6.
   - On completion, update `sync_audit` with counts and `status`.
3. `DriftDetectionService`:
   - `raiseDrift({ severity, detectionSource, expected, observed, ... })` — inserts a drift event row.
   - `reconcileOutstandingOutbox(balance, observedAccrued)` — checks pending-verify outbox rows and decides match/mismatch.
4. Freeze logic: when `observed < reserved`, set `frozen = true`, raise CRITICAL drift, set affected request rows to `DRIFT_SUSPENDED`.

**Tests:**
- S1 (unchanged → no drift)
- S2 (anniversary bonus → INFO drift)
- S3 (clawback above reserved → WARN drift)
- S4 (clawback below reserved → CRITICAL drift + freeze)
- S5 (new employee,location → row created)
- S6 (batch idempotency)
- S7 (outbox verify matches → VERIFIED)
- S8 (silent-200 → drift detected → outbox re-queued → request DRIFT_SUSPENDED) — the headline test, exercises the mock's silent-success fault injection end-to-end.

**[MAIN] receives from [MOCK]**
**Testable?** Yes. Tests use the mock's `/_mock/batch/push` to trigger real HTTP-based batch delivery.

**Design decisions at impl time:**
- What does "matches expected after outbox" mean exactly, numerically? Defined: if outbox for row has one pending-verify DEDUCT of N days, then `expected_after = our_current_accrued` (we already decremented); `observed` from batch. If `observed == expected_after`, the deduct landed. If `observed == expected_after + N`, HCM never applied (silent failure). Other deltas → INFO/WARN drift, no specific outbox match claimed.
- Whether to re-queue the outbox automatically on silent-failure detection or require admin action. Default: **re-queue automatically** — we have the idempotency key, so retry is safe; admin still sees the drift event and can intervene if needed.

---

## Stage 8 — Admin endpoints + realtime sync
**What:** Operator-facing endpoints to resolve drift, manage frozen balances, inspect the outbox, and trigger a realtime read.

**Tasks:**
1. `AdminController`:
   - `POST /api/admin/sync/realtime/:emp/:loc` — calls `HcmClient.getBalance`, runs single-row reconciliation via `BatchSyncService`'s per-row path (refactored for reuse if needed).
   - `GET /api/admin/drift?status=` — list drift events with filter.
   - `POST /api/admin/drift/:id/acknowledge` / `/resolve`.
   - `POST /api/admin/balances/:emp/:loc/unfreeze` — with invariant check (`accrued >= reserved` required).
   - `GET /api/admin/outbox?status=` — list outbox.
   - `POST /api/admin/outbox/:id/retry` — reset status and next_attempt_at.

**Tests:**
- S11 (resolve + unfreeze path, including the rejection when invariant still violates)
- Realtime sync: seed a mismatch in the mock, call the endpoint, assert drift event raised and balance updated.
- Force-retry: mark an outbox FAILED_PERMANENT in fixture; call retry; assert worker picks it up on next tick.

**[MAIN]**
**Testable?** Yes.

**Design decisions at impl time:**
- Authentication for admin endpoints. Default: **none** (documented scope limit). A real deployment would gate these.

---

## Stage 9 — End-to-end, coverage, README
**What:** Full-stack verification and documentation.

**Tasks:**
1. An E2E test suite (`test/e2e/`) that runs the most important multi-step scenarios as black-box flows:
   - Submit → approve → confirm happy path
   - Submit → approve → HCM silent-200 → batch sync → drift event → admin resolve → retry → confirm
   - Two concurrent submissions at capacity — exactly one succeeds
   - Anniversary bonus arrives mid-approval-flow
2. Coverage run:
   - `npm run test:cov` outputs console summary + HTML report in `coverage/`
   - Thresholds enforced in `jest.config.ts`: 90% line, 85% branch globally; 100% line on services touching balance data
   - README includes screenshots or text snippet of coverage output
3. README finalized:
   - Prerequisites (Node version, npm)
   - How to install
   - How to run each app individually, how to run both
   - How to run tests (unit, integration, coverage)
   - How to interpret drift events and recover (short ops guide)
   - How to run the "silent-success demo" (concrete commands that show the drift-detection flow end-to-end)

**[MAIN] [MOCK]**
**Testable?** This stage IS the test.

**Design decisions at impl time:**
- Whether to commit the `coverage/` output or just show sample output in the README. Default: commit a `coverage-summary.json` and include a coverage-summary markdown table in the README; don't commit the HTML report.

---

## Summary table

| Stage | Title | App | Produces tests? | Key risk |
|---|---|---|---|---|
| 0 | Workspace scaffolding | SHARED | No | Tooling setup time |
| 1 | Shared contracts | SHARED | Minimal | — |
| 2 | HCM Mock | MOCK | Yes (mock behavior) | Mock must be correct — it's the test substrate |
| 3 | Main service foundations | MAIN | Yes (persistence) | TypeORM + SQLite entity quirks |
| 4 | Balance core + submission | MAIN | **Heavy** (B*, A*, H9/10) | The concurrency invariant |
| 5 | Manager flows + cancel | MAIN | **Heavy** (A*, B5-7, S9/10) | State machine enforcement |
| 6 | HCM client + outbox worker | MAIN→MOCK | **Heavy** (H*) | Timing / determinism in integration tests |
| 7 | Batch sync + drift detection | MAIN←MOCK | **Heavy** (S*) | The silent-200 reconciliation math |
| 8 | Admin endpoints + realtime | MAIN | Moderate | — |
| 9 | E2E + coverage + README | ALL | E2E scenarios | Hitting coverage thresholds |

## Implementation-time decisions to flag when they arise

These are the decisions that can't be fully pinned down in the TRD and that I'll surface inline in code comments / commit messages when made:

1. Nest CLI monorepo vs separate apps (Stage 0) — default monorepo.
2. TypeORM vs Prisma vs Drizzle (Stage 0) — default TypeORM.
3. `better-sqlite3` vs `sqlite3` (Stage 3) — default `better-sqlite3`.
4. Overlap-check semantics (Stage 4) — default "any day in common."
5. Worker polling strategy in tests (Stage 6) — default: disable `@Interval` in test config, expose a manual `tick()` for deterministic tests.
6. Auto-re-queue on silent-failure detection (Stage 7) — default: re-queue automatically, drift event still logged.
7. Admin endpoint authorization (Stage 8) — default: none, scope limit documented.

---

**End of Implementation Plan.**
