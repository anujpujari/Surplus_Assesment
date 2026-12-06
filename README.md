# Reliable Webhook Processor

Receives webhook events, persists them, and processes them with background workers that keep
running correctly through duplicate deliveries, concurrent workers, retries and crashes.

**Stack:** TypeScript · NestJS (API + workers) · Next.js (dashboard) · PostgreSQL (data **and** queue) · Prisma · Zod · Jest

## Quick start

```bash
docker compose up --build        # db, migrations, api, worker-1, worker-2, dashboard
```

| Service    | URL / port                                              |
|------------|---------------------------------------------------------|
| API        | http://localhost:3000 (`POST /webhooks`)                |
| Dashboard  | http://localhost:3001                                   |
| PostgreSQL | `localhost:5433`, user/password/db `webhooks`           |

There's no other setup. If a port is taken, override it with `API_PORT`, `DASHBOARD_PORT` or `DB_PORT`.
To use different tunables, set them when starting the stack, for example `MAX_ATTEMPTS=3 docker compose up`
(see [Configuration](#configuration)).

```bash
curl -X POST localhost:3000/webhooks -H 'content-type: application/json' -d '{
  "eventId": "evt_123", "type": "order.created",
  "data": { "orderId": "ORD-1001", "customerId": "CUS-42", "simulate": "fail_then_succeed:2" } }'
# -> 202 {"accepted":true,"eventId":"evt_123","duplicate":false}
```

Other endpoints: `GET /events?status=FAILED&limit=100`, `GET /events/:eventId`,
`POST /events/:eventId/retry` (manual retry), `GET /stats`, `GET /health`.

### Demo scenarios

Each script needs only `curl` and `docker`. Run them while the stack is up. Every run uses fresh eventIds.

| Scenario | Command | What you should see |
|---|---|---|
| Duplicate event | `./scripts/demo-duplicate.sh` | 30 deliveries (25 at the same time, each with a different payload) → 30× `202`, **1** event row, **1** `processed_orders` row |
| Temporary failure | `./scripts/demo-temporary-failure.sh` | `fail_then_succeed:2`: FAILED, FAILED, SUCCEEDED, with growing backoff gaps |
| Permanent failure | `./scripts/demo-permanent-failure.sh` | `always_fail` and `fail_then_succeed:50` stop at 5/5 → `FAILED`, no further attempts. A manual retry runs attempts #6–#10 in generation 1. Retrying a SUCCEEDED event → `409` |
| Parallel processing | `./scripts/demo-parallel.sh` | 6× `slow:8`, both workers hold different events at the same time, with overlapping attempt times |
| Worker crash | `./scripts/demo-crash.sh` | `docker kill` the worker that owns a `slow:20` event. About 16 s later the other worker reclaims it with fencing token 2. Attempt 1 is `ABANDONED`, attempt 2 `SUCCEEDED`, 1 order row |
| Crash after business action | `./scripts/demo-crash-after-insert.sh` | A chaos worker exits *inside* the success transaction, after inserting into `processed_orders`. The row is rolled back (0 rows), then recovery writes exactly 1 |
| Burst (stretch) | `./scripts/demo-burst.sh` | 500 mixed events in ~3 s. `/health` stays at a few ms. All 500 end SUCCEEDED/FAILED, and `processed_orders` = number succeeded |

You can follow everything live on the dashboard. Click a row to see its attempt history.

### Tests

```bash
docker compose --profile test run --rm test       # inside Docker (uses a separate webhooks_test DB)
# or, from the host with the db container running:
cd backend && npm ci && npm test
```

There are 22 tests, all run against real PostgreSQL because the guarantees live in SQL. The important ones:

- **50 simultaneous deliveries** of one eventId over HTTP give 1 event row, 1 processed order and 1 attempt, with two processors racing.
- **20 concurrent claimers** over 60 events: every event is claimed exactly once (`SKIP LOCKED`).
- **Crash and fencing:** a stale worker's commit, heartbeat and failure write are all rejected after its lease is reaped and the event is re-claimed (token 1 vs 2).
- **Crash after the business insert, before commit:** 0 rows. After recovery, exactly 1.
- **Heartbeats:** a `slow:3` event with a 1 s lease is never stolen while a competing worker reaps and claims in a loop.
- **Retry budget:** `fail_then_succeed:10` with max 3 gives FAILED with 3 attempts and 0 orders. A manual retry continues the numbering (4, 5…) under a new generation.
- **Two full worker loops** run 120 mixed events to terminal states, with no overlapping attempts for any event.

## Architecture

```
 sender ──POST /webhooks──▶ API (NestJS) ──INSERT … ON CONFLICT DO NOTHING──▶ webhook_events
                              │ 202                                              ▲   │
                                                     claim (SKIP LOCKED), heartbeat, │   │ fenced commit
                                                     reap expired leases             │   ▼
                                           worker-1, worker-2 (NestJS app contexts) ─┘  processed_orders
                                                                                      processing_attempts
 dashboard (Next.js) ──server-side fetch──▶ API: /events, /stats, /events/:id/retry
```

One backend codebase has two entry points, `dist/api/main.js` and `dist/worker/main.js`, and both run from the same image.
The queue logic is in [`backend/src/shared/event-queue.ts`](backend/src/shared/event-queue.ts).

### Data model

- **`webhook_events`** is the inbox *and* the job queue. `event_id` is `UNIQUE`, and `payload` is written once and never updated.
  It also stores the state machine and the lease: `status`, `attempt_count` (global, never resets), `attempts_in_cycle` / `max_attempts` (current
  retry budget), `retry_generation`, `next_attempt_at`, `locked_by`, `lease_expires_at`, `lease_token` (fencing token) and `last_error`.
- **`processing_attempts`** is an append-only history with one row per attempt: `UNIQUE(webhook_event_id, attempt_number)`, worker, lease token,
  start and finish times, result (`IN_PROGRESS | SUCCEEDED | FAILED | ABANDONED`) and error.
- **`processed_orders(order_id, event_id UNIQUE, processed_at)`** is the business side effect.

```
PENDING ──claim──▶ PROCESSING ──success──▶ SUCCEEDED
   ▲                  │  │ failure, budget left ──▶ RETRY_WAIT ──(next_attempt_at)──▶ claim
   │                  │  │ failure, budget spent ─▶ FAILED ──manual retry──▶ PENDING
   │                  │ lease expired (crash) ──▶ RETRY_WAIT (or FAILED if that was the last attempt in budget)
```

### How an event moves through the system

1. **Ingest.** The API validates the body (Zod) and runs `INSERT … ON CONFLICT (event_id) DO NOTHING`, *then* returns `202`.
   Processing never happens inside the request.
2. **Claim.** One SQL statement: `SELECT … FOR UPDATE SKIP LOCKED LIMIT 1` over runnable events
   (`PENDING`/`RETRY_WAIT` with `next_attempt_at <= now()`), then an update to `PROCESSING` that sets
   `locked_by`, `lease_expires_at = now() + LEASE_TIMEOUT`, `lease_token + 1` and both attempt counters, and inserts an
   `IN_PROGRESS` attempt row. Concurrent claimers skip rows that are locked instead of waiting for them or taking them twice.
3. **Work + heartbeat.** While the event runs, the worker extends its lease every `LEASE_TIMEOUT/3`. The heartbeat only succeeds
   if the row still has the worker's `lease_token`. If it fails, the worker aborts the work and writes nothing.
4. **Commit (fenced).** In one transaction:
   `UPDATE webhook_events SET status='SUCCEEDED' WHERE id=$1 AND status='PROCESSING' AND lease_token=$mine` (must
   affect 1 row, otherwise roll back), then `INSERT INTO processed_orders … ON CONFLICT (event_id) DO NOTHING`, then the
   attempt row update. A failure goes through the same fence and moves the event to `RETRY_WAIT` with backoff, or to `FAILED`.
5. **Recover.** Every worker runs a reaper every 2 s. It finds `PROCESSING` rows with `lease_expires_at < now()`
   (`SKIP LOCKED`), marks the dangling attempt `ABANDONED` and makes the event runnable again.

## Correctness guarantees and why they hold

| Guarantee | Mechanism |
|---|---|
| A duplicate delivery never creates a second event, even when the copies arrive at the same time; the first payload wins | `UNIQUE(event_id)` + `ON CONFLICT DO NOTHING`. The index decides atomically. There's no check-then-insert race. |
| Two workers never claim the same event at the same time | Row lock + `SKIP LOCKED` inside a single claim statement. After locking, Postgres re-checks the `WHERE` on the latest row version, so an event that was just claimed is no longer `PENDING` and gets skipped. |
| Exactly one `processed_orders` row per succeeded event | The business insert and the `SUCCEEDED` transition commit together or not at all. A crash before `COMMIT` rolls both back. After `COMMIT` the event is terminal and can't be claimed again. `UNIQUE(processed_orders.event_id)` is a second, independent guard. |
| A worker that lost its lease can't corrupt state | Every worker write is conditioned on `lease_token = mine AND status = 'PROCESSING'`, and every claim increments the token. The fenced update runs *first* in the commit transaction and holds the row lock, so the reaper (which uses `SKIP LOCKED`) can't expire the lease between the check and the commit. |
| Events never stay in `PROCESSING` forever | Leases expire and are reaped by any live worker. All lease times use the **database clock** (`now()`), so clock skew between workers doesn't matter. |
| `slow:N` with N longer than the lease is not stolen from a healthy worker | Heartbeats extend the lease while the process is alive. |
| `fail_then_succeed:N` with N above the cap stops at `MAX_ATTEMPTS` | The budget check happens in the same fenced update that records the failure. |
| An event that crashes every worker that takes it doesn't loop forever | A crashed (abandoned) attempt counts against the budget. The reaper marks the event `FAILED` when the abandoned attempt was the last one allowed. |
| Manual retry is safe | `UPDATE … WHERE status = 'FAILED'`: it can't reset an event that is running or has succeeded, and only one of two simultaneous clicks wins. `attempt_count` isn't reset, so attempt numbers keep increasing. |

The guarantee is effectively-once for *database* effects, which works here because the business action is a Postgres insert in the
same transaction. It isn't exactly-once *execution*: see the first limitation below.

## Known limitations

- **The work itself can run twice; only the commit is exclusive.** If a worker stalls for longer than `LEASE_TIMEOUT_MS`
  (for example a long GC or event-loop stall, `docker pause`, or a network partition from the DB) without crashing, the lease expires and
  another worker can claim the event *while the first is still running the simulated work*. Fencing guarantees only
  one of them commits, and the stalled one discards its result at its next heartbeat or commit. That's enough when the side effect is
  the Postgres insert. A real non-transactional downstream call (for example a payment API) would need an idempotency key sent to
  that service.
- **Recovery isn't instant.** After a `docker kill`, an event waits up to `LEASE_TIMEOUT_MS + REAP_INTERVAL_MS`
  (about 15–17 s by default; measured at about 16 s) before another worker picks it up. A shorter lease recovers faster but makes it more
  likely that a slow but healthy worker loses its lease.
- **Heartbeats rely on the Node event loop.** Work that blocked the CPU synchronously for longer than the lease would starve
  the heartbeat and lead to the double-execution case above. The simulations are asynchronous, so they don't.
- **Crashes use up the retry budget.** This protects against poison events. The downside is that an infrastructure-wide
  outage that kills workers could push healthy events to `FAILED`. They are visible in the dashboard as `ABANDONED` attempts and can
  be retried manually.
- **Polling.** Idle workers poll every 500 ms, so idle pickup latency is up to 500 ms and the DB gets a steady trickle of
  cheap indexed queries. This won't scale to hundreds of workers without `LISTEN/NOTIFY` or batch claiming.
- **Ordering is best-effort.** Events are claimed roughly by `next_attempt_at`, but `SKIP LOCKED` and retries mean there's no
  strict FIFO and no ordering per `orderId`.
- **`max_attempts` is captured on the event** at ingestion and on manual retry. Changing `MAX_ATTEMPTS` affects new events
  and manual retries, not events that are already in flight.
- **Redelivery with a different payload is silently ignored** (as the brief asks). The API returns `duplicate: true` but
  doesn't flag that the payload differed.
- **No retention or pagination.** Tables grow without bound, and the API and dashboard show the latest N events (max 1000 / 200).
- **Postgres is a single point of failure** for both ingestion and processing. If it's down, the API returns `500`, so the
  sender retries, and workers back off and retry their DB calls.

## Decisions where the brief was open

- **PostgreSQL as the queue (no Redis/BullMQ).** The deciding factor is that queue state and the business write share a database,
  so "mark done" and "do the work" commit in one transaction. With a separate broker, a crash between acknowledging the job
  and committing the work is exactly the hard case, and closing it would need an outbox. Postgres also already has the primitives:
  row locks, `SKIP LOCKED`, unique constraints and transactions. That's one less moving part, and every guarantee is visible in SQL.
- **Prisma, with raw SQL for the queue statements.** Prisma handles the schema, migrations and typed reads. The claim, reaper and
  fenced writes are hand-written SQL (`$queryRaw` with parameters), because they rely on `SKIP LOCKED`, CTEs and DB-clock
  arithmetic that an ORM would hide. The migration also adds partial indexes for the claim and reaper and `CHECK` constraints
  (for example, `PROCESSING` ⇔ `locked_by` and `lease_expires_at` are set).
- **One NestJS codebase, two entry points.** The API and the worker share the queue code and schema without a monorepo build. The
  worker is a NestJS application context (dependency injection and lifecycle hooks, no HTTP server).
- **Leases + heartbeats + fencing tokens** rather than holding a DB transaction or advisory lock for the whole job. A
  long-lived transaction per in-flight job would tie up connections and block vacuum, and `slow:N` can be arbitrarily long.
- **Backoff** is `min(base · 2^(attemptsInCycle−1), max)` with ±20 % jitter, per budget cycle, so a manual retry starts with
  short delays again. A crashed attempt is retried immediately, without backoff, because the crash wasn't the event's fault.
- **`fail_then_succeed:N` counts the global attempt number**, including abandoned attempts and attempts from earlier
  manual-retry cycles, as the brief says ("by attempt number").
- **Invalid `simulate` values and missing `orderId` are rejected with `400`** at ingestion rather than stored and failed
  later. The simulate contract is enforced at the boundary.
- **Graceful shutdown** (`SIGTERM`, `docker stop`): the worker stops claiming, aborts in-flight work and gives the claims back
  immediately (`ABANDONED` attempts, event runnable). `SIGKILL` (`docker kill`) relies on lease expiry instead.
- **Duplicates return `202`**, with `duplicate: true` in the body, so the sender stops redelivering.
- **Chaos switch:** setting `CHAOS_EXIT_AFTER_BUSINESS_INSERT=<probability>` on a worker makes it exit inside the success transaction. It's used by
  the crash-after-insert demo and off by default.

## Configuration

Set these in the environment of `docker compose up`. They are shared by the API and both workers.

| Variable | Default | Meaning |
|---|---|---|
| `MAX_ATTEMPTS` | 5 | Attempts per retry budget (the first attempt counts) |
| `BASE_RETRY_DELAY_MS` / `MAX_RETRY_DELAY_MS` | 2000 / 30000 | Exponential backoff base and cap |
| `LEASE_TIMEOUT_MS` | 15000 | Lease length. Heartbeats run every third of this |
| `WORKER_CONCURRENCY` | 2 | Events in flight per worker container |
| `CHAOS_EXIT_AFTER_BUSINESS_INSERT` | 0 | Probability of crashing mid-commit (demo only) |

## What I'd do next, in priority order

1. **An idempotency key for external side effects.** If the business action becomes an HTTP call, send `event_id` as the key and
   record the downstream result before marking success. This closes the "work runs twice during a partition" limitation, which
   is the one real correctness gap.
2. **Observability for failure modes:** metrics and alerts on `FAILED` counts, lease reaps (crashes), queue depth and age of the
   oldest runnable event. Reaps and permanent failures are the signals an on-call engineer needs first.
3. **Classify errors as retryable or non-retryable**, so a malformed downstream response fails at once instead of using up the whole
   budget, plus a dead-letter view with bulk retry.
4. **`LISTEN/NOTIFY` wake-ups and batch claiming** (`LIMIT n`) to cut pickup latency and polling load as the number of workers grows.
5. **Retention and archival** of succeeded events and attempts, plus cursor pagination in the API and dashboard.
6. **Flag payload mismatches** on redelivery (store a hash and surface a conflict), since a changed payload for the same eventId
   usually means a bug on the sender's side.
