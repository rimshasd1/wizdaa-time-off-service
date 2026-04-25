# Technical Requirements Document (TRD)
## Time-Off Microservice — ExampleHR

**Author:** Rimsha Syeda
**Date:** 2026-04-25
**Status:** Final

---

## 1. Problem Statement

ExampleHR is the primary interface through which employees submit time-off requests. The Human Capital Management (HCM) system (e.g., Workday, SAP) is the authoritative source of truth for the total leave balance an employee has accrued.

The fundamental challenge is **maintaining balance integrity across two systems that can each mutate the same data independently** — without coupling every user action to HCM availability. Naively making every request synchronously depend on HCM creates a cascading failure mode: under load or partial HCM failure, requests stall waiting on HCM, DB locks accumulate, retry storms hit HCM, and healthy components degrade together. The design in this document avoids that failure mode entirely.

Both user personas — the Employee and the Manager — must always see accurate data and receive reliable, fast feedback. All synchronization with HCM is a system concern, invisible to end users.

---

## 2. User Personas

| Persona | Core Need |
|---------|-----------|
| **Employee** | View an accurate leave balance; receive immediate feedback on whether a time-off request was accepted |
| **Manager** | Approve or reject requests with confidence that the balance shown is locally valid |

---

## 3. Architectural Philosophy

This service is designed around three principles:

**1. The request ledger is the source of truth for committed leave.**
ExampleHR does not maintain a mutable `pending_days` counter that is incremented and decremented. Instead, available balance is always computed as a live aggregation:
```
available_days = hcm_snapshot.total_days - SUM(active_request_commitments)
```
This means balance cannot get corrupted by a failed decrement. The ledger is the authority.

**2. DB transactions are milliseconds only — no external calls inside locks.**
No HTTP request to HCM is made while holding a database transaction or lock. HCM reads happen before transactions open. HCM writes happen after transactions commit. The lock window is bounded by DB write latency alone, typically under 5ms.

**3. HCM is consulted asynchronously for validation and confirmation, not synchronously for gating.**
Submission is optimistic: if the local ledger shows sufficient balance, the request is accepted immediately. HCM validates async. Approval commits locally using ledger-based consistency, then writes to HCM async. The system stays available and responsive even when HCM is slow or degraded.

---

## 4. Consistency Model

### 4.1 Consistency Tiers

| Operation | Tier | Guarantee |
|-----------|------|-----------|
| `GET /balances` (fresh cache) | **Eventual** | Served from local snapshot; accurate within `SYNC_STALENESS_THRESHOLD` |
| `GET /balances` (stale cache) | **Read-your-writes** | Triggers async HCM refresh; responds with best available data plus `degraded` flag if HCM unreachable |
| `POST /requests` balance check | **Optimistic local** | Computed from local snapshot + request ledger; HCM validates async after acceptance |
| `POST /requests` conflict prevention | **Serializable** | Write transaction serializes the ledger insert; no two submissions for the same balance can double-commit |
| `PATCH /requests/:id/approve` | **Local strong consistency** | Balance recomputed from request ledger at approval time; no HCM call in the synchronous path |
| HCM deduction write | **Async, at-least-once** | Sent after commit; retried with idempotency key until confirmed or permanently failed |
| Batch push / reconciliation pull | **Eventual** | Converges `total_days` within a bounded window |

### 4.2 What "Optimistic Submission" Means

When an employee submits a request, the system computes available balance from the local snapshot and request ledger. If sufficient, the request is accepted immediately. HCM then validates the balance asynchronously:

- If HCM confirms sufficient balance: no action needed.
- If HCM finds the balance insufficient (rare — only if the snapshot is stale in a way the staleness check missed): the request is flagged `HCM_INVALIDATED`. The manager is shown the flag on approval. The employee is notified. The request is not silently cancelled.

This model trades a small window of potential over-optimism for eliminating the lock-during-network-call failure mode. Given that the snapshot is kept fresh by batch pushes and periodic reconciliation, the invalidation rate is expected to be very low in practice.

### 4.3 What "Local Strong Consistency at Approval" Means

Approval does not call HCM. It recomputes the balance from the request ledger — which is a live, serializable computation. This means approval is:
- Immune to HCM downtime
- Bounded by DB write latency only
- Consistent with all concurrent approvals and submissions via serializable write transaction

The trade-off: if HCM's balance is lower than our snapshot (and our snapshot is stale), the approval proceeds on stale data. The async HCM write that follows will either confirm or fail. If it fails, the failure is surfaced explicitly — the request does not silently enter an inconsistent state.

### 4.4 Staleness Bound

```
max_snapshot_staleness = min(SYNC_STALENESS_THRESHOLD, batch_push_frequency, RECONCILIATION_CRON_INTERVAL)
```

Under normal operation (HCM batch push functioning), staleness is bounded by push frequency. Under HCM downtime, the snapshot is served stale with a `degraded` flag. The system remains fully operational; only the `total_days` component of the balance may be stale.

---

## 5. Conflict Resolution

### 5.1 Ownership Rules

| Field | Owned By | Rule |
|-------|----------|------|
| `total_days` (in snapshot) | **HCM** | Only HCM-originated events may update this |
| Active request commitments | **ExampleHR** | Computed from the request ledger; HCM cannot modify this |
| `settlement_status` on requests | **ExampleHR** | Set when both HCM write confirmed AND snapshot updated post-deduction |
| `synced_at` on snapshot | **ExampleHR** | Updated whenever a HCM-authoritative `total_days` is received |

### 5.2 Conflict Resolution Matrix

| Scenario | Resolution |
|----------|-----------|
| Batch push `syncedAt` older than snapshot `synced_at` | **Discard** — local snapshot is newer |
| Batch push `syncedAt` newer than snapshot `synced_at` | **Apply** — update `total_days`, update `synced_at` |
| Two batch pushes arrive out of order | Apply the newer `syncedAt`, discard the older |
| Realtime HCM refresh and batch push race for same record | Last writer wins within DB transaction; `synced_at` determines which is more recent on next operation |
| Reconciliation pull vs recent batch push | Apply only if `hcm.syncedAt > snapshot.synced_at` |
| Two concurrent submissions for same balance | Serializable write transaction prevents double-commit; second submission recomputes after first commits |
| Submission and a batch push race (total_days changes mid-submission) | Submission uses the snapshot value read before the transaction; batch push updates the snapshot independently; no conflict — they write to different rows (`time_off_requests` vs `balance_snapshots`) |

### 5.3 Settlement Double-Counting Prevention

When a request is APPROVED and its HCM write is confirmed, there is a window before the next HCM snapshot update during which:
- The request's `days_requested` is still counted in `active_commitments` (correct — HCM hasn't told us its `total_days` dropped yet)
- The snapshot's `total_days` still reflects the pre-deduction value (correct — HCM batch hasn't arrived yet)

When the next batch push or reconciliation pull updates `total_days` to the post-deduction value:
- The service marks all HCM-confirmed requests whose deduction is accounted for in the new `total_days` as `settlement_status = SETTLED`
- Settled requests are excluded from `active_commitments`
- The available balance is now correctly: `new_lower_total_days - remaining_active_commitments`

This prevents double-counting: the approved request is removed from `active_commitments` at the same time `total_days` is reduced — not before.

---

## 6. Data Model

### 6.1 Balance Dimensions

Balances are tracked per `(employee_id, location_id, leave_type)`. The `leave_type` dimension (e.g., `VACATION`, `SICK`, `PERSONAL`) extends the spec's per-employee-per-location requirement to reflect how HCM partitions balances in practice.

### 6.2 `balance_snapshots`

Stores the HCM-authoritative total allocation. One row per `(employee_id, location_id, leave_type)`.

| Column | Type | Description |
|--------|------|-------------|
| `id` | UUID | Primary key |
| `employee_id` | VARCHAR | |
| `location_id` | VARCHAR | |
| `leave_type` | VARCHAR | |
| `total_days` | DECIMAL(8,2) | Latest HCM-authoritative total allocation |
| `synced_at` | TIMESTAMP | HCM-provided timestamp for this value (used for conflict resolution) |
| `created_at` | TIMESTAMP | |
| `updated_at` | TIMESTAMP | |

**There is no `pending_days` column.** Active commitments are always computed from the request ledger.

### 6.3 `time_off_requests` (The Ledger)

This table is the source of truth for committed leave. It drives the balance computation.

| Column | Type | Description |
|--------|------|-------------|
| `id` | UUID | Primary key |
| `employee_id` | VARCHAR | |
| `location_id` | VARCHAR | |
| `leave_type` | VARCHAR | |
| `start_date` | DATE | |
| `end_date` | DATE | |
| `days_requested` | DECIMAL(8,2) | Calculated at submission; immutable |
| `status` | ENUM | `PENDING`, `APPROVED`, `REJECTED`, `CANCELLED` |
| `hcm_sync_status` | ENUM | `NOT_REQUIRED`, `PENDING_WRITE`, `CONFIRMED`, `FAILED` |
| `settlement_status` | ENUM | `ACTIVE`, `SETTLED` |
| `manager_id` | VARCHAR | Set when a manager acts |
| `rejection_reason` | TEXT | |
| `hcm_confirmation_id` | VARCHAR | Transaction ID from HCM on successful deduction |
| `hcm_idempotency_key` | UUID | Sent with every HCM deduction write for retry safety |
| `idempotency_key` | VARCHAR | Client-supplied dedup key (unique constraint) |
| `created_at` | TIMESTAMP | |
| `updated_at` | TIMESTAMP | |

**`hcm_sync_status` lifecycle:**
- `NOT_REQUIRED` — request is PENDING, REJECTED, or CANCELLED; no HCM write needed
- `PENDING_WRITE` — request is APPROVED; async HCM deduction write is queued
- `CONFIRMED` — HCM confirmed the deduction
- `FAILED` — HCM deduction failed after all retries; requires attention

**`settlement_status` lifecycle:**
- `ACTIVE` — request counts toward `active_commitments` in balance computation
- `SETTLED` — request is APPROVED + CONFIRMED + the subsequent HCM snapshot has been received; excluded from `active_commitments`

### 6.4 `request_events`

Append-only event log. Every state change on a request emits an event. State is the projection of these events.

| Column | Type | Description |
|--------|------|-------------|
| `id` | UUID | |
| `request_id` | UUID | |
| `event_type` | ENUM | `SUBMITTED`, `APPROVED`, `REJECTED`, `CANCELLED`, `HCM_CONFIRMED`, `HCM_FAILED`, `SETTLED`, `HCM_INVALIDATED` |
| `payload` | JSON | Snapshot of relevant fields at event time |
| `created_at` | TIMESTAMP | |

Events enable full state replay. The `time_off_requests` table is a materialized projection of these events. If a projection diverges from the event log (detected by reconciliation), the event log wins.

### 6.5 Balance Computation Query

Available balance is always computed, never stored:

```sql
SELECT
  s.total_days
    - COALESCE(SUM(r.days_requested), 0) AS active_commitments,
  s.total_days
    - COALESCE(SUM(r.days_requested), 0) AS available_days,
  s.synced_at,
  (s.updated_at < NOW() - INTERVAL SYNC_STALENESS_THRESHOLD) AS is_stale
FROM balance_snapshots s
LEFT JOIN time_off_requests r
  ON  r.employee_id = s.employee_id
  AND r.location_id = s.location_id
  AND r.leave_type  = s.leave_type
  AND r.status IN ('PENDING', 'APPROVED')
  AND r.settlement_status = 'ACTIVE'
WHERE s.employee_id = :employeeId
  AND s.location_id = :locationId
  AND s.leave_type  = :leaveType
GROUP BY s.id
```

### 6.6 Request State Machine

```
           (employee submits)
                  │
                  ▼
           ┌────────────┐
           │  PENDING   │────────────────────────────────┐
           └─────┬──────┘                                │
                 │                               (employee cancels)
      ┌──────────┴──────────┐                            │
      │                     │                            ▼
(manager           (manager              ┌───────────────────────────┐
 approves)          rejects)             │         CANCELLED          │
      │                     │            │  settlement_status=SETTLED  │
      ▼                     ▼            └───────────────────────────┘
┌──────────┐          ┌──────────┐
│ APPROVED │          │ REJECTED │
│ hcm_sync │          │ settle=  │
│ =PENDING │          │ SETTLED  │
└────┬─────┘          └──────────┘
     │
  (async HCM write)
     │
 ┌───┴──────────┐
 │              │
(confirms)   (fails after retries)
 │              │
 ▼              ▼
hcm_sync     hcm_sync
=CONFIRMED   =FAILED
     │
(next HCM snapshot received,
 total_days reflects deduction)
     │
     ▼
settlement_status = SETTLED
(excluded from active_commitments)
```

---

## 7. API Endpoints

### 7.1 Employee-Facing

#### `GET /balances/:employeeId/:locationId/:leaveType`

Computes and returns the current balance from the snapshot + request ledger. If the snapshot is stale, triggers an async HCM refresh (does not block the response). If HCM is unreachable, the stale snapshot is served with `degraded: true`.

**Response `200 OK`:**
```json
{
  "employeeId": "EMP123",
  "locationId": "LOC-US-NY",
  "leaveType": "VACATION",
  "totalDays": 10.0,
  "activeCommitments": 2.0,
  "availableDays": 8.0,
  "syncedAt": "2026-04-25T10:30:00Z",
  "degraded": false
}
```

#### `POST /requests`

**Request body:**
```json
{
  "employeeId": "EMP123",
  "locationId": "LOC-US-NY",
  "leaveType": "VACATION",
  "startDate": "2026-05-01",
  "endDate": "2026-05-03",
  "idempotencyKey": "client-uuid"
}
```

**Execution — no HCM call, no lock held for more than microseconds:**

```
Step 1  Validate inputs (date range, leave_type exists in balance_snapshots)
Step 2  Calculate days_requested

Step 3  BEGIN SERIALIZABLE TRANSACTION
Step 4  Compute available_days from snapshot + ledger (the query in §6.5)
Step 5  IF available_days < days_requested → ROLLBACK → return 422 INSUFFICIENT_BALANCE
Step 6  INSERT time_off_requests (status=PENDING, settlement_status=ACTIVE, hcm_sync_status=NOT_REQUIRED)
Step 7  INSERT request_events (event_type=SUBMITTED)
Step 8  COMMIT

Step 9  Return 202 Accepted (immediately — HCM has not been called yet)

Step 10 [ASYNC] Call HCM realtime API to validate balance
        IF HCM confirms sufficient → no action (optimistic was correct)
        IF HCM finds insufficient balance →
          UPDATE request status = PENDING (unchanged), emit HCM_INVALIDATED event
          Surface flag to manager on next view of this request
```

> **Why no HCM call in the synchronous path?** Because holding any coordination resource (lock or transaction) during a network call creates a cascading failure risk. The serializable transaction in Steps 3–8 is purely over local DB rows and completes in milliseconds. HCM validation happens asynchronously, after the response is returned.

**Idempotency:** If `idempotencyKey` already exists, return the original request with `200 OK`. No changes.

#### `GET /requests/:id`

**Response `200 OK`:**
```json
{
  "id": "req-uuid",
  "employeeId": "EMP123",
  "locationId": "LOC-US-NY",
  "leaveType": "VACATION",
  "startDate": "2026-05-01",
  "endDate": "2026-05-03",
  "daysRequested": 3.0,
  "status": "PENDING",
  "hcmSyncStatus": "NOT_REQUIRED",
  "settlementStatus": "ACTIVE",
  "hcmInvalidated": false,
  "createdAt": "2026-04-25T09:00:00Z"
}
```

#### `GET /requests?employeeId=EMP123&status=PENDING`
List with optional filters.

#### `DELETE /requests/:id`

Cancel a `PENDING` request. Sets `status = CANCELLED`, `settlement_status = SETTLED` (excluded from active commitments immediately). Emits `CANCELLED` event. No HCM call required.

### 7.2 Manager-Facing

#### `PATCH /requests/:id/approve`

**Execution — no HCM call, short transaction:**

```
Step 1  Fetch request; verify status = PENDING

Step 2  BEGIN SERIALIZABLE TRANSACTION
Step 3  Re-compute available_days from snapshot + ledger
        (this re-check catches concurrent approvals and submissions since Step 1)
Step 4  IF available_days < days_requested → ROLLBACK → return 409 BALANCE_CHANGED
Step 5  Generate hcm_idempotency_key (UUID)
Step 6  UPDATE request: status=APPROVED, hcm_sync_status=PENDING_WRITE,
                        settlement_status=ACTIVE, manager_id, hcm_idempotency_key
Step 7  INSERT request_events (event_type=APPROVED)
Step 8  COMMIT

Step 9  Return 200 Approved (immediately — HCM has not been called yet)

Step 10 [ASYNC] Write deduction to HCM, passing hcm_idempotency_key
        IF HCM confirms →
          UPDATE hcm_sync_status = CONFIRMED
          INSERT request_events (HCM_CONFIRMED)
        IF HCM fails after all retries →
          UPDATE hcm_sync_status = FAILED
          INSERT request_events (HCM_FAILED)
          Enqueue for manual review (the approval stands; HCM write is the outstanding action)
```

> **Concurrency at approval:** The serializable transaction in Steps 2–8 recomputes the balance from the ledger, which includes all other concurrent commits. Two managers approving requests for the same employee will serialize: the second sees the balance after the first's commit. No HCM call is needed to achieve this.

#### `PATCH /requests/:id/reject`

```
BEGIN TRANSACTION
  UPDATE status = REJECTED, settlement_status = SETTLED
  INSERT request_events (REJECTED)
COMMIT
Return 200
```

No HCM call. The request is removed from `active_commitments` immediately via `settlement_status = SETTLED`.

### 7.3 System-Facing (Not User-Accessible)

#### `POST /internal/hcm/batch`

Receives a batch push from HCM.

**Body:** `[{ employeeId, locationId, leaveType, totalDays, syncedAt }, ...]`

**Execution:**
1. For each record: if `syncedAt <= snapshot.synced_at` → **discard** (stale)
2. Upsert `total_days` and `synced_at` in `balance_snapshots`
3. **Settlement pass:** for all `CONFIRMED` requests for this employee+location+leaveType where `hcm_confirmation_id` is set and the new `total_days` is consistent with the expected post-deduction value — mark `settlement_status = SETTLED`, emit `SETTLED` event
4. If computed `available_days` (post-settlement) is negative — flag affected `PENDING` requests with `at_risk = true`

### 7.4 API Error Contract

```json
{
  "statusCode": 422,
  "error": "INSUFFICIENT_BALANCE",
  "message": "Available balance (3.0 days) is less than requested (5.0 days)",
  "requestId": "trace-uuid"
}
```

| HTTP Status | Error Code | Meaning |
|-------------|------------|---------|
| `400` | `VALIDATION_ERROR` | Invalid request body |
| `404` | `NOT_FOUND` | Request or balance record does not exist |
| `409` | `BALANCE_CHANGED` | Balance changed between submission and approval |
| `409` | `INVALID_STATE_TRANSITION` | e.g., approving a cancelled request |
| `422` | `INSUFFICIENT_BALANCE` | Available balance is less than requested |

> Note: `502 HCM_UNAVAILABLE` is no longer returned to users. HCM failures are handled async and do not block user responses.

---

## 8. Async HCM Worker

A background worker (NestJS `@Processor` / Bull queue or a polling scheduler) handles all outbound HCM writes.

### 8.1 Submission Validation Worker
- Triggered after every accepted submission
- Calls HCM realtime API with `(employeeId, locationId, leaveType)`
- On insufficient balance: emits `HCM_INVALIDATED` event, flags the request

### 8.2 Deduction Write Worker
- Triggered after every approved request
- Calls `POST /hcm/balance/deduct` with `hcm_idempotency_key`
- Retries: 3 attempts, exponential backoff (1s → 2s → 4s)
- On success: updates `hcm_sync_status = CONFIRMED`, emits `HCM_CONFIRMED` event
- On permanent failure: updates `hcm_sync_status = FAILED`, emits `HCM_FAILED` event

### 8.3 Snapshot Refresh Worker
- Triggered when a balance read finds a stale snapshot
- Calls HCM realtime API, updates `balance_snapshots` if the HCM response is newer than `synced_at`
- Does not block the balance read response

---

## 9. Over-Allocation Behavior

Over-allocation occurs when a HCM batch push reduces `total_days` such that `available_days` would go negative after accounting for active commitments.

### 9.1 Decision Tree

```
HCM reduces total_days via batch push
              │
              ▼
  Run balance computation for all affected employees
              │
   available_days < 0?
       │           │
      YES           NO → normal operation
       │
       ▼
  For each PENDING request in deficit:
    Set at_risk = true on the request
    Emit AT_RISK event
    (do NOT cancel, do NOT reject)
              │
              ▼
  New submission attempt?
    → Fails with 422 INSUFFICIENT_BALANCE (available_days < 0)
              │
              ▼
  Manager attempts to approve an at_risk request?
    → System recomputes balance from ledger
    → If still negative: return 409 BALANCE_CHANGED
    → If HCM pushes a corrective grant before the attempt:
        at_risk is cleared, approval proceeds normally
```

### 9.2 What the System Does NOT Do

- **No auto-cancel.** Cancelling a request without employee consent is a product decision.
- **No auto-reject.** Rejection is a manager action.
- **No freeze.** Requests stay in `PENDING` status. Only the `at_risk` flag changes.
- **No silent approval.** An `at_risk` request cannot be approved while the balance is in deficit.

---

## 10. Failure Recovery

### 10.1 The Failure Scenarios

**Scenario A — HCM deduction write fails (FAILED status)**
The request is APPROVED locally. HCM was never debited. The request is in `active_commitments`. ExampleHR's balance is correct (the commitment is still counted). HCM's balance is too high.

Resolution: The deduction write worker retries indefinitely until HCM confirms or an operator marks it abandoned. On next HCM batch push, HCM will send a higher `total_days` than expected — the reconciliation pass detects the mismatch and flags for review.

**Scenario B — Process crash after HCM confirms, before local DB write**
The request is APPROVED locally. HCM was debited. The local `hcm_sync_status` is still `PENDING_WRITE`.

Resolution: On restart, the deduction write worker picks up all `PENDING_WRITE` requests older than `RECOVERY_INFLIGHT_THRESHOLD_SECONDS`. For each:

```
Query HCM using hcm_idempotency_key
        │
   ┌────┴──────────────────┐
   │                       │
HCM confirms it           HCM has no record
processed the deduction   of this deduction
   │                       │
   ▼                       ▼
UPDATE hcm_sync_status   hcm_idempotency_key
  = CONFIRMED            was never processed
Emit HCM_CONFIRMED       → retry the write
                         (same idempotency key,
                          so HCM is safe)
```

**Scenario C — HCM is down during recovery**
Leave `PENDING_WRITE` requests in that state. Retry on next recovery cycle. The request's days remain in `active_commitments` — the balance is not corrupted. The system simply waits for HCM to recover before settling.

### 10.2 Event Replay for State Reconstruction

If the `time_off_requests` projection ever diverges from the `request_events` log (detected by a consistency check job), the projection can be fully rebuilt by replaying the event log in order. This is the ultimate recovery mechanism.

The consistency check job runs hourly and compares: for each request, does its current status and sync state match the terminal event in `request_events`? Any mismatch triggers a replay for that request.

---

## 11. HCM Integration

| Interaction | Direction | When |
|-------------|-----------|------|
| `GET /hcm/balance/:employeeId/:locationId/:leaveType` | ExampleHR → HCM | Async after submission; async on stale balance read |
| `POST /hcm/balance/deduct` | ExampleHR → HCM | Async after approval commit |
| `POST /internal/hcm/batch` (receive) | HCM → ExampleHR | HCM bulk mutation |
| `GET /hcm/balances/batch` | ExampleHR → HCM | Periodic reconciliation pull |

**Retry policy:** 3 attempts, exponential backoff (1s → 2s → 4s). All async.

**HCM write idempotency:** `hcm_idempotency_key` (UUID) is generated and stored before the first write attempt. All retries send the same key. HCM deduplicates.

---

## 12. Reconciliation Algorithm

```
1. Fetch full corpus from HCM batch endpoint
2. For each record:
   a. IF hcm.syncedAt <= snapshot.synced_at → discard (local is newer)
   b. IF hcm.totalDays == snapshot.total_days → skip (no change)
   c. IF different → update total_days, synced_at; run settlement pass (§7.3 step 3)
3. Never modify time_off_requests.days_requested or status
4. Recompute at_risk flags for updated balances
```

---

## 13. Alternatives Considered

### 13.1 Synchronous HCM Validation at Submission
- **Pro:** Immediate authoritative answer
- **Con:** Lock held during network call; cascading failure under HCM slowness; system throughput coupled to HCM latency
- **Decision:** Rejected. Async validation achieves the same correctness guarantee without the failure coupling. Invalidation rate is low given frequent snapshot updates.

### 13.2 Mutable `pending_days` Counter
- **Pro:** Simple balance computation
- **Con:** Counter can diverge from reality on failed decrements; requires careful lifecycle management across every state transition; not replayable
- **Decision:** Rejected. Computing commitments from the request ledger is self-healing and replayable.

### 13.3 Event Sourcing Without Materialized Projection
- **Pro:** Pure event log; no derived state
- **Con:** Every read requires replaying the full event history; requires CQRS with explicit read models; excessive complexity for this scope
- **Decision:** Rejected. We use an event log for auditability and replay, but maintain a materialized projection (`time_off_requests`) for query efficiency.

### 13.4 Message Queue for Async HCM Writes (Kafka / RabbitMQ)
- **Pro:** Guaranteed delivery; durable queue; backpressure handling
- **Con:** Adds infrastructure dependency; for this scope, a DB-backed retry queue (polling `PENDING_WRITE` records) achieves the same guarantee
- **Decision:** Rejected for this scope. The DB-polling worker is sufficient and avoids external infrastructure.

### 13.5 Optimistic Locking (Version Column)
- **Pro:** Non-blocking reads; conflict detection without a lock
- **Con:** Conflict requires retry including recomputing the balance; adds complexity
- **Decision:** Rejected. Serializable transactions in SQLite are sufficient; the "lock" is the transaction itself, not a named row lock, and its duration is microseconds.

### 13.6 No Local Snapshot — Call HCM for Every Balance Read
- **Pro:** Always authoritative
- **Con:** Availability coupled to HCM; every user interaction incurs HCM latency and rate limit
- **Decision:** Rejected.

---

## 14. Testing Strategy

### Layer 1 — Unit Tests (Jest, no DB, no HTTP)
- Balance computation query: various combinations of active/settled/cancelled requests
- Request service: all state machine transitions and settlement lifecycle
- Sync service: batch upsert with timestamp guard, reconciliation diff, settlement pass
- Recovery worker: decision tree for CONFIRMED vs NOT_CONFIRMED by HCM
- Event replay: given a sequence of events, assert the correct materialized state

### Layer 2 — Integration Tests (Supertest + in-memory SQLite)
- Full request lifecycle including settlement (snapshot update triggers settlement)
- Concurrent submissions: two requests submitted simultaneously, only one fits — assert exactly one succeeds
- Concurrent approvals: assert serializable isolation prevents double-approval over available balance
- Idempotency: duplicate submission returns original, ledger unchanged
- Batch push with stale `syncedAt`: assert discard, snapshot unchanged
- Batch push reduces `total_days`: assert `at_risk` flags set on affected requests
- Batch push after HCM deduction confirmed: assert settlement occurs, committed request removed from active_commitments
- HCM_INVALIDATED flow: async validation fails, flag set, manager sees warning
- Event log consistency: after each operation, event log matches materialized state

### Layer 3 — E2E Tests (Mock HCM running as real process)
- Happy path: submit → approve → HCM write confirmed → next batch push → request settled → balance correct
- Submission, HCM async validation confirms insufficient balance: request flagged, manager warned
- Approval under concurrent submission: second submission reduces available after first approval commits
- HCM deduction write fails permanently: hcm_sync_status = FAILED, approval stands locally, balance reflects active commitment
- HCM down during async write: retries occur, confirmed on HCM recovery
- Crash simulation (process kill after approval commit, before HCM write): on restart, worker picks up PENDING_WRITE, retries, confirms
- Crash simulation: HCM confirms before crash, process dies — on restart, idempotency key proves HCM processed it, mark CONFIRMED
- Batch push causes over-allocation: at_risk set, new submissions blocked, approval blocked, corrective grant clears flag
- Reconciliation: diverged snapshot corrected, settled correctly

### Layer 4 — Contract Tests
HCM client adapter tested against mock schema for field-change resilience.

---

## 15. Mock HCM Server

Separate NestJS app. In-memory store keyed by `(employeeId, locationId, leaveType)`.

| Endpoint | Purpose |
|----------|---------|
| `GET /hcm/balance/:employeeId/:locationId/:leaveType` | Return balance with `syncedAt` |
| `POST /hcm/balance/deduct` | Apply deduction; enforce idempotency on `hcm_idempotency_key` |
| `GET /hcm/balances/batch` | Return full corpus for reconciliation pull |
| `POST /hcm/simulate/anniversary` | Increase balance and push batch to ExampleHR |
| `POST /hcm/simulate/error-mode` | Toggle whether insufficient-balance errors are returned |
| `POST /hcm/simulate/delay` | Add configurable response delay (tests retry behavior) |
| `POST /hcm/simulate/down` | Make all endpoints return 503 (tests async degraded behavior) |

---

## 16. Security & Authentication

Authentication and authorization are enforced at the API gateway layer. The gateway validates JWT tokens, enforces role-based routing, and attaches a verified identity to requests. The `POST /internal/hcm/batch` endpoint is not reachable from the public API surface.

---

## 17. Database Notes

SQLite is used per the project specification. In SQLite, serializable write transactions lock the entire database file — this serializes all writes and achieves the same correctness guarantee as row-level locking for this scope. For production at scale, PostgreSQL provides true row-level and predicate locking with higher concurrent write throughput. The TypeORM abstraction makes this a configuration change.

---

## 18. Environment Configuration

```env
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
