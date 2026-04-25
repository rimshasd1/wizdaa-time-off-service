# Time-Off Microservice — ExampleHR

## Overview

A NestJS microservice that manages employee time-off requests against an external HCM (Human Capital Management) system. The key design principle: **no HCM calls inside database transactions**. Submission and approval are optimistic and fast; all HCM synchronisation happens asynchronously.

Two apps in this repository:

| App | Port | Purpose |
|-----|------|---------|
| `time-off-service/` | 3000 | The main microservice |
| `mock-hcm/` | 3001 | Simulated HCM backend for local development and E2E tests |

---

## Prerequisites

- Node.js 18+
- npm 9+

### Check if you have them

```bash
node --version   # must print v18.x or higher
npm --version    # must print 9.x or higher
```

### Install Node.js if missing or on an older version

**macOS / Linux — recommended via nvm:**
```bash
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.39.7/install.sh | bash
source ~/.nvm/nvm.sh        # or restart your terminal
nvm install 20
nvm use 20
node --version              # should print v20.x
```

**Windows — download the installer:**
Go to https://nodejs.org and download the LTS installer (v20.x). npm is bundled with it.

**Ubuntu / Debian without nvm:**
```bash
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get install -y nodejs
node --version
```

npm 9+ ships with Node 18+, so no separate npm upgrade is needed.

---

## Setup & Run

### 1. Install dependencies

```bash
# From the root of the zip
cd time-off-service && npm install
cd ../mock-hcm && npm install
```

### 2. Start mock-hcm (terminal 1)

```bash
cd mock-hcm
npm run start
# Listening on http://localhost:3001
```

### 3. Start time-off-service (terminal 2)

```bash
cd time-off-service
npm run start
# Listening on http://localhost:3000
```

The SQLite database is created automatically at `./data/timeoff.sqlite`.

### 4. Seed initial data

The time-off-service stores a local snapshot of HCM balances. Seed both HCM and the local snapshot with one command — mock-hcm's `anniversary` endpoint pushes the batch to ExampleHR automatically:

```bash
# Seed mock-hcm AND push snapshot to time-off-service in one call
curl -X POST http://localhost:3001/hcm/simulate/anniversary \
  -H 'Content-Type: application/json' \
  -d '{"employeeId":"EMP1","locationId":"LOC-US-NY","leaveType":"VACATION","additionalDays":10}'
```

Alternatively, seed them separately:
```bash
# 1. Seed mock-hcm
curl -X POST http://localhost:3001/hcm/seed \
  -H 'Content-Type: application/json' \
  -d '{"employeeId":"EMP1","locationId":"LOC-US-NY","leaveType":"VACATION","totalDays":10,"syncedAt":"2026-04-25T00:00:00Z"}'

# 2. Push snapshot to time-off-service
curl -X POST http://localhost:3000/internal/hcm/batch \
  -H 'Content-Type: application/json' \
  -d '[{"employeeId":"EMP1","locationId":"LOC-US-NY","leaveType":"VACATION","totalDays":10,"syncedAt":"2026-04-25T00:00:00Z"}]'
```

---

## Environment Variables

Copy and adjust as needed (defaults shown):

```env
# time-off-service/.env
DATABASE_URL=./data/timeoff.sqlite
HCM_BASE_URL=http://localhost:3001
HCM_API_KEY=secret
HCM_TIMEOUT_MS=5000
HCM_RETRY_ATTEMPTS=3
HCM_RETRY_BACKOFF_MS=1000
SYNC_STALENESS_THRESHOLD_MS=300000
RECONCILIATION_CRON=0 * * * *
RECOVERY_JOB_CRON=*/5 * * * *
RECOVERY_INFLIGHT_THRESHOLD_SECONDS=60
```

---

## API Reference

### Employee endpoints

```
GET  /balances/:employeeId/:locationId/:leaveType   — current balance
POST /requests                                       — submit a time-off request
GET  /requests/:id                                   — get a single request
GET  /requests?employeeId=&status=&locationId=       — list requests
DELETE /requests/:id                                 — cancel a PENDING request
```

### Manager endpoints

```
PATCH /requests/:id/approve   — approve a PENDING request
PATCH /requests/:id/reject    — reject a PENDING request
```

### Internal (not public-facing)

```
POST /internal/hcm/batch   — receive a HCM batch push
```

### Mock HCM simulation controls

```
POST /hcm/seed                  — seed a balance record
POST /hcm/simulate/anniversary  — grant additional days + push batch
POST /hcm/simulate/error-mode   — toggle HCM error responses
POST /hcm/simulate/delay        — add response latency
POST /hcm/simulate/down         — make all HCM endpoints return 503
POST /hcm/simulate/reset        — restore normal operation
```

---

## Quick walkthrough

```bash
# 1. Check balance
curl http://localhost:3000/balances/EMP1/LOC-US-NY/VACATION

# 2. Submit request
curl -X POST http://localhost:3000/requests \
  -H 'Content-Type: application/json' \
  -d '{"employeeId":"EMP1","locationId":"LOC-US-NY","leaveType":"VACATION",
       "startDate":"2026-05-01","endDate":"2026-05-03","idempotencyKey":"req-001"}'

# 3. Approve (returns 200 immediately; HCM deduction happens async)
curl -X PATCH http://localhost:3000/requests/<id>/approve \
  -H 'Content-Type: application/json' \
  -d '{"managerId":"MGR1"}'

# 4. Simulate HCM anniversary grant
curl -X POST http://localhost:3001/hcm/simulate/anniversary \
  -H 'Content-Type: application/json' \
  -d '{"employeeId":"EMP1","locationId":"LOC-US-NY","leaveType":"VACATION","additionalDays":5}'
```

---

## Running Tests

```bash
cd time-off-service

# Unit tests (no DB, no HTTP)
npm test

# Integration + E2E tests (in-memory SQLite + Supertest, HCM mocked)
npm run test:e2e

# Full combined coverage report (unit + integration + E2E)
npm run test:cov
# Opens coverage/index.html for line-by-line proof
```

### What's covered

| Layer | Count | What's tested |
|-------|-------|---------------|
| Unit | 28 | Balance computation, state machine transitions, worker retry logic, recovery decision tree |
| Integration | 12 | Full request lifecycle, idempotency, concurrent submissions, batch push conflict resolution, filter queries |
| E2E | 5 | Happy path → settlement, permanent HCM failure, optimistic submission + HCM invalidation, over-allocation at-risk flagging, crash recovery |

---

## Architecture highlights

- **No HCM calls inside transactions.** The serializable write transaction is bounded by DB write latency only (~5ms). HCM is never a latency dependency for user-facing responses.
- **Ledger-based balance.** Available balance = `total_days` (HCM snapshot) − `SUM(active commitments)`. There is no mutable `pending_days` counter that can diverge.
- **Optimistic submission.** Requests are accepted based on the local snapshot. HCM validates asynchronously; mismatches surface as `hcmInvalidated` flags, not silent cancellations.
- **Idempotent HCM writes.** Every deduction write carries a `hcmIdempotencyKey` stored before the first attempt. Retries and recovery both use the same key — HCM deduplicates safely.
- **Settlement prevents double-counting.** A confirmed request stays in `active_commitments` until the subsequent HCM batch push confirms `total_days` has been reduced. At that point both are updated atomically.
- **Event log.** Every state change on a request emits an append-only event. The `time_off_requests` table is a materialized projection that can be rebuilt from the event log.
