# Technical Requirements Document
## ExampleHR — Time-Off Microservice

**Status:** v2 — production-hardened after multi-perspective code review
**Author:** Engineering
**Last updated:** 2026-04-25

> **Changelog vs v1**
> - Reconciliation logic (§7.6) now sum-aggregates over all pending-verify outboxes — handles multi-deduct cases the v1 design did not.
> - Freeze decision moved out of `applySyncObservation` into explicit caller responsibility (BatchSync / RealtimeSync). The post-restore freeze case (silent-200 recovery) is now correctly evaluated.
> - Worker has a startup `IN_FLIGHT` reaper to recover from process crashes.
> - Worker `tick()` is mutex-guarded so an overlapping `@Interval` cannot double-process.
> - HcmSync no longer reaches into the `time_off_requests` table directly — uses a `RequestStatusPort` (architect MAJOR).
> - Idempotency unique index is now composite `(employee_external_id, idempotency_key)` — multiple employees can share the same client-side key.
> - `bodyMatches` for idempotency now includes `reason` (was silently ignored).
> - Overlap check is now inside the reservation transaction (atomic with the reserve).
> - Drift events now carry `related_request_id` for direct operator navigation.
> - Manager queue rewritten as a single JOIN (was O(N·M) try/catch).
> - Realtime sync is now transactional.
> - SQL fragments parameterised; defensive `Number.isInteger` guards on day inputs.

---

## 1. Overview

The Time-Off Microservice is the system of engagement for employee leave requests at ExampleHR. It owns the lifecycle of every request from submission through manager decision through confirmation with the upstream HCM (Workday/SAP class), and it maintains a per-employee per-location balance projection that stays correct even when HCM is slow, silent, or wrong.

HCM is the **system of record** for leave balances. Our service is the **system of engagement**: it gives employees an instant response, lets managers approve with confidence, and reconciles with HCM reliably enough that user-facing balance numbers never lie by more than one reconciliation cycle.

## 2. Goals and Non-Goals

### 2.1 Goals
- Correctness: no double-spend under concurrency, ever.
- Defensiveness: survive HCM silence, HCM lies (200 with no effect), HCM 5xx, HCM slowness, HCM duplicate-apply on retry.
- Instant employee feedback on submission: a success or failure answer in the request path, without waiting for HCM.
- Manager approval decisions against valid, fresh data.
- Observable drift between our projection and HCM, with explicit operator-resolvable events.
- Full test coverage of edge cases against a real, deployable HCM mock.

### 2.2 Non-Goals (explicit scope limits)
- Multi-tenant isolation, authentication/authorisation beyond simple role checks.
- Horizontal scaling of the outbox worker (single-instance; SQLite doesn't benefit from multi-writer anyway).
- Frontend.
- Policy engine for leave types (vacation vs sick vs bereavement). Balances are treated as a single undifferentiated pool per `(employee, location)`.
- Auto-resolution of drift. All drift events are surfaced for operator action; the system explicitly refuses to silently heal.
- Cancellation after HCM confirmation. Cancellation is only supported while the request is `PENDING_APPROVAL`. Post-confirmation cancellation requires an admin-initiated compensation and is out of scope for this iteration.

## 3. System Architecture

### 3.1 Component overview

```
┌──────────────────────────────────────────────────────────────────────┐
│                        ExampleHR Time-Off Service                    │
│                          (NestJS + SQLite)                           │
│                                                                      │
│   ┌──────────────┐   ┌──────────────┐   ┌──────────────────────┐    │
│   │ Employee API │   │ Manager API  │   │ HCM Integration API  │    │
│   └──────┬───────┘   └──────┬───────┘   └──────────┬───────────┘    │
│          │                  │                      │                 │
│   ┌──────▼──────────────────▼──────────────────────▼──────────┐     │
│   │                    Application Services                   │     │
│   │  ┌─────────────┐ ┌─────────────┐ ┌──────────────────────┐ │     │
│   │  │ TimeOff     │ │ Balance     │ │ HcmSync              │ │     │
│   │  │ Service     │ │ Service     │ │ Service              │ │     │
│   │  └─────────────┘ └─────────────┘ └──────────────────────┘ │     │
│   └────────────────────────────────┬──────────────────────────┘     │
│                                    │                                 │
│   ┌────────────────────────────────▼──────────────────────────┐     │
│   │                     Persistence Layer                     │     │
│   │    balances · requests · outbox · drift_events            │     │
│   │               · sync_audit · employees                    │     │
│   └───────────────────────────────────────────────────────────┘     │
│                                                                      │
│   ┌───────────────────────────────────────────────────────────┐     │
│   │  Outbox Worker (Nest scheduled task, in-process)          │     │
│   │  polls outbox · calls HCM client · handles retry/backoff  │     │
│   └──────────────────────────┬────────────────────────────────┘     │
│                              │                                       │
└──────────────────────────────┼───────────────────────────────────────┘
                               │ HTTP
                               ▼
┌──────────────────────────────────────────────────────────────────────┐
│                        HCM Mock Server                               │
│                         (NestJS, separate app)                       │
│                                                                      │
│   - GET/POST realtime balance endpoints (with idempotency)           │
│   - Batch push generator (emits full corpus to our /hcm/batch)       │
│   - Fault injection admin endpoints (silent success, 5xx, slow)      │
│   - Anniversary bonus / admin correction simulators                  │
│   - In-memory state with explicit reset for tests                    │
└──────────────────────────────────────────────────────────────────────┘
```

### 3.2 NestJS module breakdown

| Module | Responsibility |
|---|---|
| `EmployeesModule` | Read-only profiles, manager lookup. Seeded at boot. |
| `BalancesModule` | `Balance` entity, reservation/release operations, frozen-state handling. |
| `TimeOffModule` | Request lifecycle, submission validation, state transitions, approval/rejection. |
| `HcmSyncModule` | Outbox write/read, HCM HTTP client, batch receive endpoint, drift detection, `sync_audit`. |
| `AdminModule` | Drift event management, manual unfreeze, force-retry outbox, trigger realtime read. |
| `HealthModule` | Liveness/readiness. |
| `PersistenceModule` | TypeORM + SQLite setup, migrations, entities. |

### 3.3 Two processes, one repository

```
/apps
  /timeoff-service   → Main NestJS microservice (port 3000)
  /hcm-mock          → Mock HCM (port 3100)
/libs
  /contracts         → Shared DTOs and enums (HCM API shape, batch push shape)
```

The two apps are independently runnable: `npm run start:timeoff` and `npm run start:hcm-mock`. Tests spin both up.

## 4. Data Model

### 4.1 Design principles
- **SQLite-friendly**: integer PKs for internal FKs, UUIDs where external uniqueness matters (request IDs, idempotency keys).
- **Version columns** on mutable rows (`balances`) for optimistic concurrency on non-reserve operations.
- **Every mutation is timestamped.** `created_at` + `updated_at` on every table.
- **No denormalized available_days column.** `available = accrued_days - reserved_days` is always derived; otherwise it's a third place drift can happen.

### 4.2 Tables

#### `employees`
| Column | Type | Notes |
|---|---|---|
| `id` | INTEGER PK | |
| `external_id` | TEXT UNIQUE | The HCM's employee identifier |
| `name` | TEXT NOT NULL | |
| `email` | TEXT NOT NULL | |
| `manager_external_id` | TEXT NULL | Reference to another employee's external_id |
| `home_location_id` | TEXT NOT NULL | |
| `hire_date` | TEXT NOT NULL | ISO date |
| `created_at`/`updated_at` | DATETIME | |

Seeded at startup from a fixture file. Not mutated at runtime in this iteration.

#### `balances`
| Column | Type | Notes |
|---|---|---|
| `id` | INTEGER PK | |
| `employee_external_id` | TEXT NOT NULL | |
| `location_id` | TEXT NOT NULL | |
| `accrued_days` | INTEGER NOT NULL | HCM's authoritative total, in whole days. Must be ≥ 0. |
| `reserved_days` | INTEGER NOT NULL DEFAULT 0 | Sum of days in `PENDING_APPROVAL` + `APPROVED` requests. Must be ≥ 0 and ≤ `accrued_days` unless frozen. |
| `version` | INTEGER NOT NULL DEFAULT 1 | Monotonic; bumped on every update. |
| `frozen` | BOOLEAN NOT NULL DEFAULT 0 | True if a drift event put this row into hold. |
| `frozen_reason` | TEXT NULL | Free-form for operator visibility. |
| `last_hcm_sync_at` | DATETIME NULL | |
| `last_hcm_sync_source` | TEXT NULL | `BATCH` | `REALTIME` | `INITIAL` |
| `created_at`/`updated_at` | DATETIME | |
| UNIQUE(`employee_external_id`, `location_id`) | | |

Units are whole days. Partial days are out of scope; the TRD assumes full-day PTO, which matches the spec's example ("10 days... requests 2 days").

#### `time_off_requests`
| Column | Type | Notes |
|---|---|---|
| `id` | TEXT PK (UUID) | Also used as HCM idempotency key for the deduct operation |
| `employee_external_id` | TEXT NOT NULL | |
| `location_id` | TEXT NOT NULL | |
| `start_date` | TEXT NOT NULL | ISO date, inclusive |
| `end_date` | TEXT NOT NULL | ISO date, inclusive |
| `days` | INTEGER NOT NULL | Computed at submission, validated. Calendar days for this iteration. |
| `status` | TEXT NOT NULL | See §5.1 state machine |
| `idempotency_key` | TEXT NULL | Client-supplied header value. UNIQUE composite with `employee_external_id` (per-employee scope). |
| `manager_external_id` | TEXT NULL | Who decided it |
| `decision_reason` | TEXT NULL | Rejection reason or cancellation note |
| `decided_at` | DATETIME NULL | |
| `created_at`/`updated_at` | DATETIME | |

Index on `(employee_external_id, status)` for queue queries and overlap checks.

#### `outbox`
Every write intended for HCM goes through this table. The worker is the only code that calls HCM's realtime write API.

| Column | Type | Notes |
|---|---|---|
| `id` | INTEGER PK | |
| `operation_type` | TEXT NOT NULL | `HCM_DEDUCT` is the only type in scope. (`HCM_RESTORE` is noted as an extension point.) |
| `request_id` | TEXT NOT NULL | FK to `time_off_requests.id` |
| `employee_external_id` | TEXT NOT NULL | |
| `location_id` | TEXT NOT NULL | |
| `days` | INTEGER NOT NULL | |
| `idempotency_key` | TEXT UNIQUE NOT NULL | Sent to HCM as `Idempotency-Key` header |
| `status` | TEXT NOT NULL | `PENDING` → `IN_FLIGHT` → `SUCCEEDED_PENDING_VERIFY` → `VERIFIED` OR → `FAILED_RETRYABLE` → `FAILED_PERMANENT` |
| `attempts` | INTEGER NOT NULL DEFAULT 0 | |
| `next_attempt_at` | DATETIME NOT NULL | Scheduling field; worker selects `WHERE status IN (PENDING, FAILED_RETRYABLE) AND next_attempt_at <= now`. |
| `last_error` | TEXT NULL | Truncated HCM error payload. |
| `hcm_response` | TEXT NULL | JSON-encoded last response body, for audit. |
| `created_at`/`updated_at` | DATETIME | |

The outbox is the central defensive primitive. It exists so that (a) the user-facing submission path never waits on HCM, (b) HCM writes can retry idempotently, (c) every HCM write has a durable intent record even if the process dies mid-flight.

#### `drift_events`
Every mismatch between our projection and HCM gets a row.

| Column | Type | Notes |
|---|---|---|
| `id` | INTEGER PK | |
| `employee_external_id` | TEXT NOT NULL | |
| `location_id` | TEXT NOT NULL | |
| `detection_source` | TEXT NOT NULL | `BATCH` | `OUTBOX_VERIFY` | `REALTIME_READ` |
| `expected_accrued` | INTEGER NOT NULL | What we thought HCM had |
| `observed_accrued` | INTEGER NOT NULL | What HCM reports |
| `reserved_at_detection` | INTEGER NOT NULL | Snapshot of our `reserved_days` when detected |
| `severity` | TEXT NOT NULL | `INFO` (benign update, e.g. anniversary) ` | `WARN` (unexpected but safe) | `CRITICAL` (would push available negative) |
| `status` | TEXT NOT NULL | `OPEN` | `ACKNOWLEDGED` | `RESOLVED` |
| `related_outbox_id` | INTEGER NULL | For `OUTBOX_VERIFY` drift |
| `related_request_id` | TEXT NULL | For navigation back to the affected request |
| `notes` | TEXT NULL | Resolution notes |
| `detected_at` | DATETIME NOT NULL | |
| `resolved_at` | DATETIME NULL | |

`CRITICAL` drift always implies the balance row is frozen. Freeze is the safety mechanism; drift is the record.

#### `sync_audit`
One row per batch sync or bulk realtime operation. Per-row changes are implicit in balance `updated_at` and drift events.

| Column | Type | Notes |
|---|---|---|
| `id` | INTEGER PK | |
| `sync_type` | TEXT NOT NULL | `BATCH` | `REALTIME_READ` |
| `correlation_id` | TEXT NULL | HCM-supplied batch ID |
| `started_at` | DATETIME NOT NULL | |
| `completed_at` | DATETIME NULL | |
| `records_received` | INTEGER | |
| `records_created` | INTEGER | New balance rows |
| `records_updated` | INTEGER | |
| `drifts_detected` | INTEGER | |
| `status` | TEXT NOT NULL | `IN_PROGRESS` | `SUCCESS` | `PARTIAL` | `FAILED` |
| `error` | TEXT NULL | |

### 4.3 Concurrency invariant (the one that matters)

**Invariant:** at all times, for any `(employee, location)`, `0 ≤ reserved_days ≤ accrued_days`, **unless** the row is `frozen = true`.

The `frozen` escape hatch exists because batch sync can legally set `accrued_days` below `reserved_days` (admin clawback). When that happens, we preserve both numbers and freeze new reservations; we do **not** silently discard existing reservations to restore the invariant. That would destroy user-facing approvals.

This invariant is enforced by a single atomic `UPDATE`:

```sql
UPDATE balances
SET reserved_days = reserved_days + :days,
    version = version + 1,
    updated_at = CURRENT_TIMESTAMP
WHERE employee_external_id = :emp
  AND location_id = :loc
  AND frozen = 0
  AND (accrued_days - reserved_days) >= :days;
```

Affected-rows = 0 → insufficient balance or frozen. One query, one transaction, no application-side locking.

## 5. State Machines

### 5.1 Request status

```
            submit
 (none) ───────────────► PENDING_APPROVAL
                           │    │    │
                    manager│    │    │employee
                    approve│    │rej │cancel
                           ▼    ▼    ▼
                       APPROVED  REJECTED  CANCELLED
                           │
                  outbox succeeded
                  + verified (next batch)
                           ▼
                       CONFIRMED
                           │
                  batch reveals HCM
                  never applied the deduct
                           ▼
                   DRIFT_SUSPENDED ────► (manual resolve)
                           │                   │
                  retry successful             │
                           ▼                   ▼
                       CONFIRMED          FAILED

 APPROVED ──────► FAILED  (outbox exhausted retries,
                           hard 4xx from HCM, etc.)
```

Terminal states: `CONFIRMED`, `REJECTED`, `CANCELLED`, `FAILED`.
Transient that can stall: `APPROVED`, `DRIFT_SUSPENDED`.

Every transition is logged to a lightweight `request_transitions` event table (optional, built if time permits; otherwise transitions are inferable from `status` + `updated_at` + `decided_at`).

### 5.2 Outbox status

```
 PENDING ──────────► IN_FLIGHT ────2xx────► SUCCEEDED_PENDING_VERIFY
    ▲                   │                              │
    │                   │5xx/timeout                   │batch verify
    │                   ▼                              │
    └────── FAILED_RETRYABLE                 ┌─────────┴─────────┐
                        │                    │                   │
                        │max attempts        │matches            │mismatch
                        ▼                    ▼                   ▼
                 FAILED_PERMANENT         VERIFIED         (drift event +
                        │                                  outbox re-queued
                        │                                  or request →
                        │                                  DRIFT_SUSPENDED)
                        ▼
         (4xx from HCM — invalid request)
                  Request → FAILED
                  Reservation released
```

## 6. API Surface

Base URL: `/api`. All endpoints return JSON. All 4xx/5xx responses follow a uniform error envelope:

```json
{ "error": { "code": "INSUFFICIENT_BALANCE", "message": "...", "details": {...} } }
```

### 6.1 Employee-facing

#### `GET /api/employees/:employeeId/balances`
Returns all balances for an employee.

Response 200:
```json
{
  "employeeId": "E001",
  "balances": [
    {
      "locationId": "US",
      "accruedDays": 10,
      "reservedDays": 2,
      "availableDays": 8,
      "frozen": false,
      "lastSyncedAt": "2026-04-25T10:00:00Z"
    }
  ]
}
```

#### `GET /api/employees/:employeeId/balances/:locationId`
Same as above but scoped to one location. 404 if the `(employee, location)` combination has no balance row.

#### `POST /api/employees/:employeeId/time-off`
Submit a time-off request.

Headers: `Idempotency-Key` (optional but recommended).

Body:
```json
{
  "locationId": "US",
  "startDate": "2026-06-01",
  "endDate": "2026-06-05",
  "reason": "Family trip"
}
```

Responses:
- **201 Created**: request created, reservation held.
  ```json
  {
    "id": "req_7f3...",
    "status": "PENDING_APPROVAL",
    "days": 5,
    "availableDaysAfter": 3
  }
  ```
- **400**: date range invalid (end < start, in the past, malformed).
- **409 INSUFFICIENT_BALANCE**: not enough available.
- **409 BALANCE_FROZEN**: balance is frozen pending drift resolution.
- **409 OVERLAPPING_REQUEST**: overlaps an existing non-terminal request.
- **404**: no balance row exists for `(employee, location)`.
- **422**: `daysRequested` exceeds a max (e.g., >60 days), defensive sanity limit.

**Idempotency:** if `Idempotency-Key` is present and a request with the same key + same employee exists, return that request's current state with 200 (not 201). Do not create a second reservation. If the key matches but the body differs, return 409 `IDEMPOTENCY_KEY_CONFLICT`.

#### `GET /api/employees/:employeeId/time-off`
List the employee's requests. Supports `?status=PENDING_APPROVAL,APPROVED` filter and `?limit=&offset=`.

#### `GET /api/employees/:employeeId/time-off/:requestId`
Fetch one request. 404 if not found or doesn't belong to the employee.

#### `POST /api/employees/:employeeId/time-off/:requestId/cancel`
Cancel the employee's own pending request.

Allowed only when `status = PENDING_APPROVAL`. Releases the reservation.

- 200 on success.
- 409 if status is not `PENDING_APPROVAL`.
- 404 if not found.

### 6.2 Manager-facing

#### `GET /api/managers/:managerId/queue`
Returns all requests where the employee's `manager_external_id = :managerId` and `status = PENDING_APPROVAL`.

#### `POST /api/time-off/:requestId/approve`
Body: `{ "managerId": "M001" }`

Flow:
1. Load request. Must be `PENDING_APPROVAL`.
2. Verify `managerId` actually manages this request's employee.
3. Re-check balance row is not `frozen`. (A drift event may have frozen it between submission and approval.)
4. In a single transaction: set `status = APPROVED`, `decided_at = now`, `manager_external_id = managerId`. Insert an `outbox` row with `operation_type = HCM_DEDUCT`, `idempotency_key = request.id`.
5. Worker eventually drains the outbox.

Responses:
- 200 with updated request.
- 403 if not the employee's manager.
- 409 if not in `PENDING_APPROVAL` or balance is frozen.
- 404 if not found.

#### `POST /api/time-off/:requestId/reject`
Body: `{ "managerId": "M001", "reason": "Team capacity" }`

Flow: transactionally set `status = REJECTED`, release reservation (`reserved_days -= request.days`). No outbox row; HCM never knew about this request.

### 6.3 HCM integration — receiving

#### `POST /api/hcm/batch`
HCM pushes the full corpus.

Body:
```json
{
  "correlationId": "batch_2026-04-25T00:00:00Z",
  "generatedAt": "2026-04-25T00:00:00Z",
  "balances": [
    { "employeeId": "E001", "locationId": "US", "accruedDays": 15 },
    { "employeeId": "E002", "locationId": "UK", "accruedDays": 8 }
  ]
}
```

Response 200:
```json
{
  "syncId": 42,
  "recordsReceived": 2,
  "recordsCreated": 0,
  "recordsUpdated": 2,
  "driftsDetected": 0
}
```

**Idempotency:** if a `sync_audit` row with this `correlationId` already exists in `SUCCESS` status, return that row's summary with 200. Don't re-apply.

**Partial failure policy:** each balance row is applied in its own transaction. One row's failure doesn't block others. Failed rows are logged; `status = PARTIAL` when any failed.

### 6.4 Admin

#### `POST /api/admin/sync/realtime/:employeeId/:locationId`
Force a realtime HCM read, reconcile, and update local balance. Used for on-demand refresh and for testing.

#### `GET /api/admin/drift?status=OPEN`
List drift events.

#### `POST /api/admin/drift/:driftId/resolve`
Body: `{ "notes": "Confirmed with HCM admin, balance now correct" }`
Sets status to `RESOLVED`. Does **not** unfreeze the balance — that's a separate endpoint because the two decisions are often different.

#### `POST /api/admin/balances/:employeeId/:locationId/unfreeze`
Body: `{ "reason": "HCM admin restored accrued to 15" }`
Clears `frozen = false`, clears `frozen_reason`. Only valid when `accrued_days >= reserved_days`.

#### `GET /api/admin/outbox?status=FAILED_RETRYABLE,FAILED_PERMANENT`
List outbox rows for operator inspection.

#### `POST /api/admin/outbox/:id/retry`
Reset status to `PENDING`, `next_attempt_at = now`, worker will pick up on next poll.

## 7. Core Business Logic — Flows

Each flow below is specified as "inputs → preconditions → state changes → outputs → failure modes." The **state changes** section lists every table touched, in order, inside a single DB transaction unless otherwise noted.

### 7.1 Submit time-off request

**Inputs:** `employeeId`, `locationId`, `startDate`, `endDate`, `reason?`, `Idempotency-Key?`
**Preconditions:** employee exists; balance row exists and not frozen; dates valid; requested days ≥ 1 and ≤ 60.

**Flow:**
1. If `Idempotency-Key` present, look for an existing request. If found with matching body, return 200 + existing state. If found with non-matching body, 409.
2. Compute `days = calendarDays(startDate, endDate)`.
3. Check for overlapping requests in `PENDING_APPROVAL` or `APPROVED` state for same employee. 409 if overlap.
4. Attempt conditional reservation:
   ```sql
   UPDATE balances
   SET reserved_days = reserved_days + :days, version = version + 1
   WHERE employee_external_id = :emp AND location_id = :loc
     AND frozen = 0
     AND (accrued_days - reserved_days) >= :days
   ```
5. If 0 rows affected: fetch balance row; if frozen → 409 `BALANCE_FROZEN`; else → 409 `INSUFFICIENT_BALANCE`.
6. Insert `time_off_requests` row with `status = PENDING_APPROVAL`.
7. Commit.
8. Return 201.

**Failure modes:**
- DB contention on balance row: SQLite serializes writes. Under load, some requests will retry transparently at the driver level. No special handling needed.
- Partial commit (e.g., reservation succeeded, request insert failed): impossible, both in one transaction.
- Race between two identical submissions: the second's overlap check catches it; failing that, the reservation check catches it (if over capacity).

### 7.2 Manager approval

**Inputs:** `requestId`, `managerId`
**Preconditions:** request exists and is `PENDING_APPROVAL`; manager is the employee's manager; balance row not frozen.

**Flow:**
1. Load request with `SELECT ... WHERE id = ?`.
2. Verify `status = PENDING_APPROVAL` (else 409).
3. Load employee; verify `manager_external_id = managerId` (else 403).
4. Load balance; verify `frozen = false` (else 409 `BALANCE_FROZEN`).
5. In transaction:
   - `UPDATE time_off_requests SET status='APPROVED', manager_external_id=?, decided_at=now, updated_at=now WHERE id=?`
   - `INSERT INTO outbox (operation_type='HCM_DEDUCT', request_id=?, employee_external_id=?, location_id=?, days=?, idempotency_key=request.id, status='PENDING', attempts=0, next_attempt_at=now)`
6. Commit.
7. Return 200.

**Failure modes:**
- Race between two managers approving: `UPDATE ... WHERE status='PENDING_APPROVAL'` guards against double-approval; second call returns 409.
- Balance frozen between submission and approval: detected at step 4. Reservation is preserved; manager sees `BALANCE_FROZEN` and must wait for drift resolution.

### 7.3 Manager rejection

**Flow:**
1. Load request, verify `PENDING_APPROVAL`, verify manager.
2. In transaction:
   - `UPDATE time_off_requests SET status='REJECTED', decision_reason=?, manager_external_id=?, decided_at=now WHERE id=?`
   - `UPDATE balances SET reserved_days = reserved_days - :days, version = version + 1 WHERE employee_external_id=? AND location_id=?`
3. Commit.

No HCM involvement. The request never became a real commitment upstream.

### 7.4 Employee cancel (pending only)

Same shape as rejection, but triggered by the employee and with `status='CANCELLED'`.

### 7.5 Outbox worker

Runs on a Nest `@Interval(2000)` (every 2s in prod, configurable shorter for tests).

**Flow per tick:**
1. `SELECT ... FROM outbox WHERE status IN ('PENDING', 'FAILED_RETRYABLE') AND next_attempt_at <= now ORDER BY created_at ASC LIMIT 10`.
2. For each row, in its own transaction:
   - `UPDATE outbox SET status='IN_FLIGHT', attempts = attempts + 1 WHERE id = ? AND status IN ('PENDING', 'FAILED_RETRYABLE')` (the WHERE guard prevents double-processing).
   - If 0 rows affected (another worker got it first — defensive, not expected in single-instance): skip.
   - Call HCM via HTTP client: `POST /hcm/v1/balances/:emp/:loc/deduct` with `Idempotency-Key: <outbox.idempotency_key>` and body `{ days }`.
   - Handle response:
     - **2xx**: set `status = 'SUCCEEDED_PENDING_VERIFY'`, record `hcm_response`. In the same transaction, update the request: `status = 'CONFIRMED'`, and update balance: `accrued_days -= days, reserved_days -= days, version++`. Commit.
     - **4xx**: set `status = 'FAILED_PERMANENT'`, record error. Update request: `status = 'FAILED'`. Release reservation: `reserved_days -= days`. Commit.
     - **5xx / network error / timeout**: set `status = 'FAILED_RETRYABLE'`, `next_attempt_at = now + backoff(attempts)`, record error. Commit.
     - If `attempts >= MAX_ATTEMPTS` (e.g., 5): set `status = 'FAILED_PERMANENT'`, request `status = 'FAILED'`, release reservation, drift event with severity `WARN` for operator visibility.

**Backoff:** exponential, `min(2^attempts * 1000ms, 60s)` with ±20% jitter.

**Why `SUCCEEDED_PENDING_VERIFY` instead of terminal `SUCCEEDED`?** Because HCM might have 200'd with no effect (silent success). The outbox row remains pending-verify until either (a) the next batch sync confirms the HCM state matches our expectation, or (b) a realtime read confirms. This is the drift-detection safety net specified in §7.7.

### 7.6 Receive HCM batch

**Flow:**
1. Validate body shape; start `sync_audit` row with `status='IN_PROGRESS'`.
2. For each balance in the batch (each in its own transaction):
   - Look up local balance row.
   - If not found: insert with `accrued_days = batch.accruedDays`, `reserved_days = 0`, `last_hcm_sync_source='BATCH'`. Increment `recordsCreated`.
   - If found:
     - Compute `expected_accrued = current.accrued_days` (what we last believed).
     - Compute `observed_accrued = batch.accruedDays`.
     - If `observed_accrued != expected_accrued` AND there's an outstanding outbox row in `SUCCEEDED_PENDING_VERIFY` for this row, compute whether observed matches "expected after that outbox row succeeded" — if yes, mark outbox `VERIFIED`. If not, drift event + outbox re-queued OR request → `DRIFT_SUSPENDED` depending on magnitude.
     - Update `accrued_days = observed_accrued`, `last_hcm_sync_at = now`, `last_hcm_sync_source='BATCH'`, `version++`.
     - If `observed_accrued < reserved_days`: set `frozen = true`, `frozen_reason = 'HCM accrued ({observed}) below reserved ({reserved})'`. Drift event severity `CRITICAL`.
     - If `observed_accrued != expected_accrued` and no outbox explains it: drift event severity `INFO` (likely anniversary/admin change; benign).
     - Increment `recordsUpdated` and `driftsDetected` counters.
3. Close sync_audit row with `status='SUCCESS'` (or `PARTIAL` if any per-row failed).

**The silent-200 detection mechanism (v2 — sum-aggregate over pending outboxes):**

The v1 design reasoned about each pending-verify outbox independently, which produced incorrect attributions when two requests for the same `(employee, location)` were both pending verification. v2 reasons over the SUM of pending deductions:

```
Let priorAccrued      = local accrued before this batch (already debited on commit).
Let priorReserved     = local reserved before this batch.
Let pendingSum        = Σ days of all outboxes in SUCCEEDED_PENDING_VERIFY for this row.
Let observed          = HCM's reported accruedDays in this batch entry.

Three deterministic outcomes:

  Case A — observed == priorAccrued
    → All pending deducts actually applied on HCM. Mark all outboxes VERIFIED.

  Case B — observed == priorAccrued + pendingSum
    → HCM did not apply ANY of the pending deducts (silent-200 on all).
       For each outbox row:
         - Move request → DRIFT_SUSPENDED
         - Reset outbox to PENDING (same idempotency_key — HCM will dedupe
           if it secretly applied)
       Restore the aggregate reservation: reserved_days += pendingSum.
       Raise ONE CRITICAL drift event covering the whole set, with the
       outbox + request ids in `notes` for traceability.

  Case C — anything else (partial application, or HCM-side change layered)
    → Cannot disambiguate from the available signal. Raise WARN drift,
       leave outboxes in SUCCEEDED_PENDING_VERIFY for operator inspection.
       (v1 incorrectly auto-marked these VERIFIED, hiding silent failures.)

After the above, freeze decision is made on the FINAL state:
  if accrued_days < reserved_days → freeze + accompanying CRITICAL drift.

Worked example — single pending verify (still works):
  priorAccrued=15, priorReserved=0, pendingSum=5, observed=20
  → Case B: silent-200, restore reservation (reserved becomes 5),
     accrued = 20 (HCM truth). Invariant 20 >= 5 holds, no freeze.

Worked example — two pending verifies, both silent-200:
  priorAccrued=15 (committed −5 then −2 from 22), priorReserved=0,
  pendingSum=5, observed=22
  Hmm wait — prior was 20, commits decrement: −3 then −2 → priorAccrued=15.
  observed=20 (HCM unchanged). priorAccrued + pendingSum = 15 + 5 = 20 ✓
  → Case B: both outboxes re-queued, reservation restored to 5, request
     statuses → DRIFT_SUSPENDED. Single CRITICAL drift event.

Worked example — partial application (1 applied, 1 not):
  priorAccrued=15, pendingSum=5, observed=17 (HCM applied one of size 3)
  → Case C: WARN drift, both outboxes left in PENDING_VERIFY for review.
```

### 7.7 Realtime HCM read

Admin endpoint. `GET /hcm/v1/balances/:emp/:loc`, reconcile as a single-row batch sync. Useful for testing and for manual verification.

### 7.8 Drift resolution

An operator inspects drift events via `GET /api/admin/drift`. Options:
- **Resolve without unfreezing:** marks the event handled but leaves balance frozen (e.g., investigating further).
- **Resolve + unfreeze:** once the balance row invariant is restored (e.g., HCM sent a correcting batch), unfreeze. Fails if `accrued_days < reserved_days`.
- **Force-cancel affected requests:** out of scope for this iteration; an admin would do this by rejecting/cancelling the requests directly.

## 8. HCM Mock Server Design

### 8.1 What the mock simulates

The mock is a real, separately-runnable NestJS app. It exists because the hardest bugs in this system happen *across the network boundary* — silent success, duplicate apply, timeout mid-response. Jest-level stubs can't reproduce that realistically.

### 8.2 Emulated HCM endpoints

These mimic what a real HCM would expose. Our service's `HcmClient` calls these.

#### `GET /hcm/v1/balances/:employeeId/:locationId`
Returns current balance. 404 if not seeded. Supports fault injection.

#### `POST /hcm/v1/balances/:employeeId/:locationId/deduct`
Headers: `Idempotency-Key` (required, 400 if missing).
Body: `{ "days": number }`
Responses: 200 with updated balance, 400 on invalid days, 409 on insufficient balance (HCM-side check).

**Idempotency:** the mock stores `(idempotencyKey → response)` for the lifetime of the process. Replaying the same key returns the original response without mutating state.

### 8.3 Fault injection (admin-only on mock, not real HCM)

These let tests deterministically produce failure modes.

| Endpoint | Effect |
|---|---|
| `POST /_mock/fault/silent-success` body `{ count, scope }` | Next `count` writes matching `scope` (e.g., specific employee, or `*`) return 200 but don't persist. Scope is matched then decremented. |
| `POST /_mock/fault/http-error` body `{ count, status }` | Next `count` writes return the given status (500, 503, etc.). |
| `POST /_mock/fault/slow` body `{ count, delayMs }` | Next `count` writes delay by `delayMs`. |
| `POST /_mock/fault/network-drop` body `{ count }` | Next `count` writes hang (for timeout tests). |
| `POST /_mock/fault/clear` | Clear all fault state. |

### 8.4 State-manipulation endpoints (for scenario setup)

| Endpoint | Effect |
|---|---|
| `POST /_mock/balances/:emp/:loc` body `{ accruedDays }` | Set a balance (seeding / admin correction simulation). |
| `POST /_mock/anniversary/:emp` body `{ bonusDays, locationId? }` | Add `bonusDays` to the employee's balance(s). Simulates work-anniversary grant. |
| `POST /_mock/batch/push` body `{ targetUrl }` | Emit the full current corpus as a POST to `targetUrl` (our `/api/hcm/batch`). Used to simulate HCM-initiated batch. |
| `POST /_mock/reset` | Clear all state. Called between test cases. |

### 8.5 Why the mock is a real server (not a Jest stub)

Each edge case below requires real HTTP:

- **Silent success:** only demonstrable over-the-wire; a Jest stub saying "I returned 200 but didn't mutate" is tautological. A real server with fault injection proves the *client* correctly treats 200 as unverified.
- **Idempotency across retries:** the mock persists idempotency state across HTTP calls. Our outbox must retry the same key and observe the mock dedupe.
- **Timeout handling:** only a slow server produces real socket timeouts. A promise that never resolves isn't the same thing.
- **Batch push:** the mock actively POSTs to our service — this tests our `/hcm/batch` endpoint, not our client.

## 9. Challenges and Alternatives Considered

### 9.1 Challenge: Over-booking under concurrency

**The problem.** If the reservation is a two-step (`SELECT available; if enough, INSERT`), two concurrent requests can each see enough balance and both succeed.

**Solution chosen: single atomic conditional UPDATE.**
```sql
UPDATE balances
SET reserved_days = reserved_days + :days
WHERE ... AND (accrued_days - reserved_days) >= :days
```
Affected-rows gives success/failure. One round trip, atomic at the DB layer.

**Alternatives considered:**
- **Pessimistic lock (`SELECT FOR UPDATE`):** SQLite doesn't support it cleanly. Also over-engineered for a single-writer DB.
- **Optimistic concurrency (version column, retry on mismatch):** works, but requires a retry loop in application code. The conditional UPDATE achieves the same thing in one shot.
- **Application-level mutex:** doesn't survive process restart. Incorrect.
- **Outbox-only (no local reservation):** would let two concurrent approvals both insert outbox rows exceeding balance; HCM would reject one, the user has already seen "approved". Bad UX and a state-machine nightmare.

**Why the chosen approach wins:** simplest, atomic at the storage layer, survives restart, testable deterministically. The `frozen` escape valve cleanly handles the one case the invariant can't hold (admin clawback).

### 9.2 Challenge: HCM returns 200 OK but did nothing (silent success)

**The problem.** The spec calls this out explicitly: "we can count on HCM to send back errors... however this may not always be guaranteed." So our commitment cannot hinge on HCM's response being truthful.

**Solution chosen: pending-verification status on every HCM write, reconciled by the next batch.**

After a 200 from HCM, our outbox row sits at `SUCCEEDED_PENDING_VERIFY`, not terminal. The next batch sync verifies whether HCM's reported `accrued_days` matches what we expected after the write. If it doesn't — and the outstanding outbox entry is the only pending mutation — we raise a drift event and re-emit.

**Alternatives considered:**
- **Read-after-write on every HCM call:** safest, but doubles HCM traffic and doubles latency. Expensive. We could keep it as a per-request policy flag (e.g., for balances already near zero), but not as default.
- **Trust HCM 200s:** the spec forbids this.
- **Periodic per-employee verify loop (not tied to batch):** adds a third sync path. Unnecessary if batch sync is frequent enough; mentioned as extension.

### 9.3 Challenge: Batch sync lands mid-flight

**The problem.** Between the moment a request enters the outbox and the moment HCM confirms the deduct, HCM might push a batch that reflects the *pre-deduct* state. If we naively overwrite `accrued_days`, we'll think the deduct never happened — even if it did.

**Solution chosen: outstanding outbox-aware reconciliation.** When the batch updates a balance row, we look at outstanding outbox rows for that `(emp, loc)`. The "expected accrued after outbox success" is compared to the batch's observation. Match → verify outbox. Mismatch → drift event. The batch *does* update `accrued_days` to the observed value regardless — HCM is the source of truth.

**Alternatives considered:**
- **Quiesce outbox during batch:** add a sync lock so no HCM writes happen while batch is applying. Works but delays user-facing confirmations. Rejected as over-cautious.
- **Ignore batches for rows with in-flight outbox:** loses drift-detection signal. Rejected.
- **Timestamp-based ordering (write happened-before batch or after):** HCM clocks aren't necessarily comparable to ours. Fragile.

### 9.4 Challenge: Batch shows `accrued < reserved`

**The problem.** Admin clawback on HCM can legitimately drop accrued below what we have reserved. Invariant breaks.

**Solution chosen: freeze the balance row, preserve reservations, log `CRITICAL` drift, surface to admin.**

Freezing blocks **new** reservations and **new approvals**. Existing reservations are untouched — they represent real approvals that real users are expecting. Resolution is manual: either HCM sends a corrective batch, or an admin cancels specific requests, or an admin unfreezes with operational context.

**Alternatives considered:**
- **Auto-cancel most-recent reservations until invariant holds:** silently revokes user-visible approvals. Unacceptable.
- **Let `accrued < reserved` persist with no freeze:** invites new reservations that compound the problem. Unacceptable.
- **Hard fail (service-level error) on next write to that row:** same as freeze but with worse observability. Freeze is just the named version of this.

### 9.5 Challenge: Duplicate submission by mistake or retry

**The problem.** Client retries a submission due to its own network issue. Without idempotency, we create two reservations and two requests.

**Solution chosen: `Idempotency-Key` header scoped per employee, stored on the request row.**

A repeat with the same key returns the same request. A repeat with the same key but differing body returns 409.

**Alternatives considered:**
- **Deduplicate by content hash (no explicit header):** false positives when two employees legitimately want the same dates. Rejected.
- **Server-generated request IDs returned synchronously, client-driven retries keyed to that ID:** not idempotent for the *first* submission. Rejected.

### 9.6 Challenge: Cancellation scope

**Decision:** in scope for `PENDING_APPROVAL`. Out of scope once approved. Post-confirmation cancellation would need a `HCM_RESTORE` outbox type, its own state in the request machine, and reasoning about the window where a cancellation races the original deduct's completion. Valuable but not within a take-home's scope. The extension point is named in the TRD; implementing it is a future PR.

### 9.7 Challenge: Units (calendar days vs business days)

**Decision:** calendar days for this iteration. The HCM mock and our math are in whole days; adding business-day calculation would require holiday calendars per location, which expands scope for little architectural insight. Stated up front in §4.2.

### 9.8 Challenge: Scope of `employeeId` — does it include a tenant?

**Decision:** no tenant boundary in this iteration. `external_id` is globally unique in our namespace. Documented as a non-goal.

## 10. Test Strategy

### 10.1 Philosophy

Our tests are the deliverable. The spec says so: *"the value of your work lies in the rigor of your tests."* Every design decision in this TRD is motivated by testability as much as correctness.

Three layers:

1. **Unit tests** — pure functions. Validators, date math, state-transition guards, backoff calculation. Fast, no I/O. Jest only.
2. **Service tests** — a real SQLite in-memory DB, real TypeORM, real Nest providers, HCM client mocked at the HTTP layer. Exercises all service-layer logic against real persistence. These are the bulk of the suite.
3. **Integration tests** — spin up both NestJS apps (timeoff-service + hcm-mock) over real HTTP on ephemeral ports. Exercise full flows including fault injection. These are where silent-success, timeout, duplicate-apply, and batch-while-outbox-inflight scenarios are validated.

We do **not** mock what we own. The only mocks are at the HCM HTTP boundary — and even those are replaced by the real mock HCM server for integration tests.

### 10.2 Edge cases that must be covered

Each of these maps to at least one test. Many map to several.

#### Balance math and reservation
| ID | Scenario | Why it matters |
|---|---|---|
| B1 | Submit with sufficient balance → reserved goes up | Happy path sanity |
| B2 | Submit with exactly available days → reserved == accrued, available = 0 | Boundary of the invariant |
| B3 | Submit 1 day over available → 409 INSUFFICIENT_BALANCE, no state change | Core safety |
| B4 | Two concurrent submissions, total exceeds available → exactly one succeeds | The race the system exists to prevent |
| B5 | Reject pending request → reserved goes down by exactly the request's days | Release correctness |
| B6 | Cancel pending request → reserved goes down; same as reject | Alt release path |
| B7 | Approve pending → reservation preserved, outbox row created | Approval doesn't release |
| B8 | Submit → approve → HCM 200 → balance accrued and reserved both decrease by days | Confirmation math |
| B9 | Submit when balance row doesn't exist → 404 | Defensive default |

#### HCM reliability
| ID | Scenario | Why it matters |
|---|---|---|
| H1 | HCM returns 200 normally → request → CONFIRMED, outbox → SUCCEEDED_PENDING_VERIFY | Happy path |
| H2 | HCM returns 500 → outbox → FAILED_RETRYABLE, retried with backoff | Transient failure |
| H3 | HCM returns 500 then 200 on retry → eventually CONFIRMED | Retry success |
| H4 | HCM returns 400 (invalid combo) → outbox → FAILED_PERMANENT, request → FAILED, reservation released | Hard failure |
| H5 | HCM times out → outbox → FAILED_RETRYABLE, retried | Network failure |
| H6 | Max retries exhausted → FAILED_PERMANENT, request FAILED, reservation released, drift event WARN | Final giving-up |
| H7 | HCM silent-200 (mock fault) → outbox PENDING_VERIFY → next batch detects drift → drift event CRITICAL | The headline defensive case |
| H8 | Outbox retry sends same idempotency key → mock dedupes, no double-apply | Idempotency end-to-end |
| H9 | Idempotency-Key on submission, duplicate submit → one request, one reservation | Idempotency at API edge |
| H10 | Idempotency-Key with different body → 409 IDEMPOTENCY_KEY_CONFLICT | Defensive idempotency |

#### Batch sync and drift
| ID | Scenario | Why it matters |
|---|---|---|
| S1 | Batch with unchanged balances → no drift events | Baseline |
| S2 | Batch with anniversary bonus (accrued up) → balance updated, drift event INFO | Spec-called-out scenario |
| S3 | Batch with admin clawback, accrued > reserved after → balance updated, drift event WARN | Legitimate decrease |
| S4 | Batch with admin clawback, accrued < reserved after → balance frozen, drift event CRITICAL | The dangerous decrease |
| S5 | Batch with brand-new (employee, location) → balance row created | HCM introduces a new dimension |
| S6 | Batch idempotency — same correlationId twice → second call no-ops, returns original summary | Replay safety |
| S7 | Batch while outbox is PENDING_VERIFY and HCM matches expected → outbox → VERIFIED | Happy reconciliation |
| S8 | Batch while outbox is PENDING_VERIFY and HCM doesn't match → drift event CRITICAL, outbox re-queued, request → DRIFT_SUSPENDED | The silent-200 → drift → recovery path |
| S9 | Submit while frozen → 409 BALANCE_FROZEN | Freeze enforcement |
| S10 | Approve while frozen → 409 BALANCE_FROZEN | Freeze enforcement mid-lifecycle |
| S11 | Drift resolve + unfreeze → balance unfrozen only when invariant holds | Admin path |

#### Authorization and misuse
| ID | Scenario | Why it matters |
|---|---|---|
| A1 | Non-manager attempts approval → 403 | Role enforcement |
| A2 | Approve an already-approved request → 409 | State machine enforcement |
| A3 | Reject an already-rejected request → 409 | State machine enforcement |
| A4 | Cancel after approval → 409 (not supported) | Scope enforcement |
| A5 | Submit request that overlaps an existing PENDING/APPROVED → 409 | Business rule |
| A6 | Submit with end_date < start_date → 400 | Input validation |
| A7 | Submit with dates in the past → 400 | Input validation |
| A8 | Submit with days > 60 → 422 | Defensive sanity limit |

### 10.3 Coverage target and measurement

- **Target:** ≥ 90% line, ≥ 85% branch across `apps/timeoff-service/src/**`. 100% line/branch on files under `*/services/` touching balance data.
- **Measurement:** Jest's `--coverage` with the Istanbul reporter. Output includes a summary table and an HTML report under `coverage/`.
- **CI check:** `npm run test:cov` fails if thresholds not met (configured in `jest.config.ts`).
- **HCM mock coverage is reported separately** but is not held to the same threshold — it is test infrastructure, not product code.

### 10.4 What tests intentionally do NOT cover

- Load and performance. SQLite single-writer limits are known; benchmarking doesn't validate design.
- Authentication. Out of scope.
- UI integration. No UI.
- HCM real-world schemas. We emulate a canonical shape; any real integration is an adapter layer not specified here.

## 10.5 Operational concerns addressed in v2

| Concern | v1 status | v2 fix |
|---|---|---|
| Process crash mid-flight strands `IN_FLIGHT` outbox rows | Stranded forever (no reaper) | `OutboxWorker.onModuleInit` calls `OutboxService.reapStaleInFlight(60s)` — resets stale rows to `PENDING` |
| `@Interval(2000)` could overlap a slow tick | Unguarded | `tick()` is mutex-guarded with an in-process boolean; `scheduledTick` is a no-op when prior tick is still running |
| HcmSync writing directly to `time_off_requests` | Tight coupling | `RequestStatusPort` (TimeOff side) called by HcmSync. Each transition is a guarded conditional UPDATE so stale outbox retries can't corrupt status |
| Multi-pending-verify reconciliation | Math wrong (per-outbox) | Sum-aggregate (TRD §7.6 above) |
| Silent-200 recovery freeze | Skipped | Explicit `freezeIfInvariantBroken` call after restoration |
| Worker silent on commit failure after HCM 200 | Logged + continued | Throws to roll back the transaction; raises CRITICAL drift in a fresh transaction; resets outbox to PENDING for retry (HCM dedupes via idempotency key) |
| Idempotency unique index | Globally unique on key alone (would 500 across employees) | Composite `(employee_external_id, idempotency_key)` partial unique index |
| `bodyMatches` for idempotency | Ignored `reason` (silently returned original) | Includes `reason` — different reason → 409 |
| Manager queue performance | O(N·M) try/catch as control flow | Single SQL JOIN |
| Realtime sync transactionality | Three writes outside any transaction | Wrapped in `ds.transaction` |
| Raw SQL fragments with interpolated `days` | String interpolation (latent injection) | Parameterised via `setParameter` + `Number.isInteger` guards |
| Drift event traceability | `related_outbox_id` only | Adds `related_request_id` |

## 11. Observability (brief)

- Structured logging via Nest's Logger with request correlation IDs.
- Every state transition on a request logs one line with request ID, from-state, to-state, actor.
- Every outbox transition logs with outbox ID, HCM idempotency key, attempt count, status.
- Every drift event logs with severity.
- Admin endpoints expose counts for dashboards.

Full metrics/tracing is out of scope.

## 12. Open questions and explicit deferrals

These are decisions we'd want to make with product input before a real deployment, but that don't block the take-home:

- **Partial-day leave.** Currently whole days only.
- **Multiple leave types.** Currently a single balance pool per `(employee, location)`.
- **Cancellation after approval.** Requires `HCM_RESTORE` outbox type and cancellation-vs-deduct race handling. Extension point.
- **Auto-resolve drift in specific safe cases** (e.g., accrued went UP by exactly anniversary-bonus-amount). Requires policy. Extension point.
- **Multi-location transfer.** Employee changes location mid-year; balance migration semantics. Out of scope.

---

**End of TRD.**
