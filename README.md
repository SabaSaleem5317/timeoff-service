# ExampleHR — Time-Off Microservice

A NestJS-based microservice that owns the lifecycle of employee time-off requests and synchronises balances with an upstream HCM (Workday/SAP-class) system. Built as a take-home engineering exercise.

**Documents:**
- [`docs/TRD.md`](docs/TRD.md) — Technical Requirements Document
- [`docs/IMPLEMENTATION_PLAN.md`](docs/IMPLEMENTATION_PLAN.md) — ordered build plan with the 10 stages

## Highlights

- **Two NestJS apps in one repo:** the time-off microservice and a deployable HCM mock with fault injection.
- **Defensive integration:** outbox pattern + idempotency keys + batch reconciliation + drift detection. The system survives HCM 5xx, timeouts, duplicate-apply races, multi-deduct silent-200 (HCM returns 2xx without applying), commit-failure recovery, and process crashes (IN_FLIGHT outbox reaper).
- **Concurrency invariant enforced at the DB layer:** atomic conditional UPDATE for reservations — no application-level locking, no double-spend. **Verified by 100 parallel worker_threads racing for 50 slots** (real cross-process contention, not in-process Promise.all).
- **257 tests across three suites** (233 unit + 19 integration + 5 E2E), with **97% line / 87% branch coverage**, threshold-enforced in CI.
- **Production-hardened in v2** after multi-perspective code review: see [`docs/TRD.md`](docs/TRD.md) §10.5 changelog.

## Repo layout

```
/apps
  /timeoff-service     → main microservice (port 3000)
    /src
      /admin           → drift / unfreeze / outbox / realtime-sync admin endpoints
      /balances        → atomic-reservation BalancesService + controller
      /common          → BusinessError + GlobalExceptionFilter (uniform error envelope)
      /employees       → seeding + EmployeesService (manager auth checks)
      /hcm-sync        → HcmClient + Outbox + OutboxWorker + BatchSync + DriftDetection
      /persistence     → TypeORM entities, SQLite setup
      /time-off        → TimeOffService (submit/approve/reject/cancel) + controllers
      /health          → liveness/readiness
    /test-utils        → in-memory test app builder
  /hcm-mock            → deployable HCM mock (port 3100) with fault-injection admin endpoints
/libs
  /contracts           → shared DTOs, enums, error codes
/test
  /integration         → both apps over real HTTP, exercises outbox + batch sync
  /e2e                 → black-box multi-step lifecycle scenarios
  setup.ts             → reflect-metadata import for ts-jest
/docs
  TRD.md               → full technical requirements
  IMPLEMENTATION_PLAN.md
```

## Prerequisites

- Node.js ≥ 18.18
- npm ≥ 9

## Install

```
npm install
```

## Running locally

Both apps in parallel:

```
npm run start:all
```

Individually:

```
npm run start:timeoff      # port 3000
npm run start:hcm-mock     # port 3100
```

Dev mode with watch:

```
npm run start:timeoff:dev
npm run start:hcm-mock:dev
```

## Testing

| Command | What it runs |
|---|---|
| `npm test` | Unit + service tests with in-memory SQLite (~233 tests, ~25s) |
| `npm run test:integration` | Spins up both apps over real HTTP and drives them with supertest (~19 tests, ~25s, includes a 100-parallel-worker concurrency stress test) |
| `npm run test:e2e` | Black-box multi-step lifecycle scenarios (~5 tests, ~5s) |
| `npm run test:cov` | **Combined** unit + integration + E2E coverage report — fails if thresholds not met |
| `npm run test:cov:unit` | Unit-only coverage (faster; doesn't include integration-only branches) |
| `npm run test:all` | All three suites in sequence |

### Coverage targets (threshold-enforced via `jest.cov.config.ts`)

| Scope | Lines | Branches | Statements | Functions |
|---|---|---|---|---|
| Global (`apps/timeoff-service/src/**` + `libs/contracts/src/**`) | ≥ 90% | ≥ 85% | ≥ 90% | ≥ 90% |
| `apps/timeoff-service/src/balances/` (concurrency-critical) | ≥ 98% | ≥ 85% | ≥ 98% | 100% |

### Latest measured coverage (combined unit + integration + E2E)

```
Statements   : 96.79% ( 815/842 )
Branches     : 87.18% ( 279/320 )
Functions    : 96.85% ( 154/159 )
Lines        : 96.94% ( 762/786 )
```

The HTML report lands under `coverage/lcov-report/index.html` after `npm run test:cov`.

## Configuration

| Env var | Default | Used by |
|---|---|---|
| `TIMEOFF_PORT` | `3000` | timeoff-service |
| `HCM_MOCK_PORT` | `3100` | hcm-mock |
| `HCM_BASE_URL` | `http://localhost:3100` | timeoff-service → HCM client |
| `HCM_REQUEST_TIMEOUT_MS` | `5000` | HCM client |
| `DB_PATH` | `./data/timeoff.sqlite` | TypeORM (use `:memory:` for tests) |
| `OUTBOX_WORKER_AUTO` | `true` | Outbox worker — set `false` to disable the @Interval and drive `tick()` manually |
| `OUTBOX_MAX_ATTEMPTS` | `5` | Outbox retry ceiling |
| `SKIP_SEED` | `false` | Set `true` to disable the boot-time fixture seeder |

## Test taxonomy (mapped to TRD §10.2 edge cases + v2 hardening)

| Suite | Coverage |
|---|---|
| Unit / service | B1-B9 (balance math), A1-A8 (auth + validation), H9-H10 (idempotency at API edge), S1-S6 + S9-S11 (drift), backoff math, request-status guarded transitions, IN_FLIGHT reaper, commit-failure recovery, transaction rollback on enqueue failure, cross-employee idempotency, idempotency reason-conflict |
| Integration | H1-H8 (HCM reliability), S7 (verify outbox), S8 (silent-200 end-to-end), **multi-pending-verify cases (all-applied / all-silent / partial)**, **100 worker_threads racing for 50 reservation slots** (true cross-process atomicity proof) |
| E2E | Happy path, silent-success → drift → admin resolve, concurrent submissions at capacity, anniversary mid-flow, manager queue |

## Demonstrating the silent-success drift detection (the headline defensive case)

```bash
# 1. Start both apps
npm run start:all

# 2. Seed an HCM balance
curl -X POST http://localhost:3100/_mock/balances/E001/US \
  -H 'Content-Type: application/json' -d '{"accruedDays": 20}'

# 3. Submit + approve a request (assuming default seed data is in place)
SUBMIT=$(curl -s -X POST http://localhost:3000/api/employees/E001/time-off \
  -H 'Content-Type: application/json' \
  -d '{"locationId":"US","startDate":"2030-09-01","endDate":"2030-09-05"}')
ID=$(echo "$SUBMIT" | jq -r .id)

# 4. Configure HCM mock to silently swallow the next deduct
curl -X POST http://localhost:3100/_mock/fault/silent-success \
  -H 'Content-Type: application/json' -d '{"count": 1}'

# 5. Approve — the worker picks it up, HCM returns 200 but doesn't apply
curl -X POST "http://localhost:3000/api/time-off/$ID/approve" \
  -H 'Content-Type: application/json' -d '{"managerId":"M001"}'
sleep 3   # let the worker tick (or set OUTBOX_WORKER_AUTO=true)

# 6. Local says CONFIRMED; HCM still shows 20 — drift!
curl http://localhost:3000/api/employees/E001/time-off/$ID
curl http://localhost:3100/hcm/v1/balances/E001/US

# 7. Push a batch from HCM (still showing original balance)
curl -X POST http://localhost:3000/api/hcm/batch \
  -H 'Content-Type: application/json' \
  -d "{\"correlationId\":\"demo-$(date +%s)\",\"generatedAt\":\"2026-04-25T00:00:00Z\",\"balances\":[{\"employeeId\":\"E001\",\"locationId\":\"US\",\"accruedDays\":20}]}"

# 8. List drift events — CRITICAL severity, OUTBOX_VERIFY source
curl 'http://localhost:3000/api/admin/drift?status=OPEN'

# 9. Request is now DRIFT_SUSPENDED, outbox is back to PENDING (same idempotency key)
curl http://localhost:3000/api/employees/E001/time-off/$ID
curl 'http://localhost:3000/api/admin/outbox?status=PENDING'
```

## Documented scope limits (TRD §2.2 / §9)

These are explicit non-goals for this iteration:

- Cancellation post-approval (requires `HCM_RESTORE` outbox type — designed in TRD §9.6)
- Auto-resolution of drift (system is deliberately defensive: surface, never auto-heal silently)
- Authentication/authorization (manager checks via request body identity)
- Multi-tenant
- Partial-day leave / multiple leave types
- Calendar days only (no holiday calendars)

## Known operational caveats

- The outbox worker is in-process. Restart pauses sync until the process is up; no data is lost (outbox is durable).
- SQLite limits concurrent writers to 1. Fine for this exercise; a real deployment would move to Postgres.
- TypeORM `synchronize: true` in dev/test for simplicity; production would use migrations.

## Documentation

- [Technical Requirements Document](docs/TRD.md)
- [Implementation Plan](docs/IMPLEMENTATION_PLAN.md)
