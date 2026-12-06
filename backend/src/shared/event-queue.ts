import { Prisma, PrismaClient } from '@prisma/client';

/** A claim that a worker currently holds. `leaseToken` is the fencing token for every later write. */
export interface ClaimedEvent {
  id: string;
  eventId: string;
  orderId: string;
  payload: Prisma.JsonValue;
  attemptNumber: number;
  attemptsInCycle: number;
  maxAttempts: number;
  retryGeneration: number;
  leaseToken: bigint;
  attemptId: string;
}

export interface ReapedEvent {
  id: string;
  eventId: string;
  status: 'RETRY_WAIT' | 'FAILED';
  lockedBy: string | null;
}

/** Thrown when a worker tries to write for an event whose lease it no longer owns. */
export class LeaseLostError extends Error {
  constructor(eventId: string) {
    super(`lease lost for ${eventId}: another worker owns it or it was reaped`);
    this.name = 'LeaseLostError';
  }
}

export interface CompleteHooks {
  /**
   * Called inside the success transaction after the processed_orders insert and before COMMIT.
   * Used by tests (and the chaos switch) to simulate a crash after the business action.
   */
  afterBusinessInsert?: () => Promise<void> | void;
}

/**
 * PostgreSQL-backed job queue on top of the webhook_events table.
 *
 * Invariants:
 *  - Only a claim moves an event into PROCESSING, and every claim increments lease_token.
 *  - Every write a worker makes for an event is conditioned on
 *    (status = 'PROCESSING' AND lease_token = <its token>), so a worker that lost its lease
 *    (crashed, paused, partitioned) can never overwrite the state of the new owner.
 *  - The business insert and the SUCCEEDED transition commit in the same transaction.
 *  - All times come from the database clock (now()), so worker clock skew cannot affect leases.
 */
export class EventQueue {
  constructor(private readonly db: PrismaClient) {}

  /**
   * Atomically claims the next runnable event, in a single statement:
   * lock one row with FOR UPDATE SKIP LOCKED, mark it PROCESSING with a fresh lease and a new
   * fencing token, bump both attempt counters and append an IN_PROGRESS attempt row.
   * SKIP LOCKED makes concurrent claimers pass over rows another transaction is claiming
   * instead of blocking on them or claiming them twice.
   */
  async claim(workerId: string, leaseTimeoutMs: number): Promise<ClaimedEvent | null> {
    const rows = await this.db.$queryRaw<
      Array<{
        id: string;
        event_id: string;
        order_id: string;
        payload: Prisma.JsonValue;
        attempt_count: number;
        attempts_in_cycle: number;
        max_attempts: number;
        retry_generation: number;
        lease_token: bigint;
        attempt_id: string;
      }>
    >`
      WITH candidate AS (
        SELECT id
        FROM webhook_events
        WHERE status IN ('PENDING', 'RETRY_WAIT')
          AND next_attempt_at <= now()
        ORDER BY next_attempt_at, created_at
        LIMIT 1
        FOR UPDATE SKIP LOCKED
      ),
      claimed AS (
        UPDATE webhook_events e
        SET status            = 'PROCESSING',
            locked_by         = ${workerId},
            lease_token       = e.lease_token + 1,
            lease_expires_at  = now() + make_interval(secs => ${leaseTimeoutMs}::double precision / 1000),
            attempt_count     = e.attempt_count + 1,
            attempts_in_cycle = e.attempts_in_cycle + 1,
            updated_at        = now()
        FROM candidate
        WHERE e.id = candidate.id
        RETURNING e.id, e.event_id, e.order_id, e.payload, e.attempt_count, e.attempts_in_cycle,
                  e.max_attempts, e.retry_generation, e.lease_token
      ),
      attempt AS (
        INSERT INTO processing_attempts
          (id, webhook_event_id, attempt_number, retry_generation, worker_id, lease_token, result, started_at)
        SELECT gen_random_uuid(), id, attempt_count, retry_generation, ${workerId}, lease_token,
               'IN_PROGRESS'::"AttemptResult", now()
        FROM claimed
        RETURNING id
      )
      SELECT claimed.*, attempt.id AS attempt_id FROM claimed, attempt
    `;
    const r = rows[0];
    if (!r) return null;
    return {
      id: r.id,
      eventId: r.event_id,
      orderId: r.order_id,
      payload: r.payload,
      attemptNumber: r.attempt_count,
      attemptsInCycle: r.attempts_in_cycle,
      maxAttempts: r.max_attempts,
      retryGeneration: r.retry_generation,
      leaseToken: r.lease_token,
      attemptId: r.attempt_id,
    };
  }

  /** Extends the lease. Returns false if the lease is no longer ours (the worker must stop). */
  async heartbeat(ev: ClaimedEvent, leaseTimeoutMs: number): Promise<boolean> {
    const n = await this.db.$executeRaw`
      UPDATE webhook_events
      SET lease_expires_at = now() + make_interval(secs => ${leaseTimeoutMs}::double precision / 1000),
          updated_at = now()
      WHERE id = ${ev.id}::uuid
        AND status = 'PROCESSING'
        AND lease_token = ${ev.leaseToken}
    `;
    return n === 1;
  }

  /**
   * Performs the business action and marks the event SUCCEEDED in ONE transaction.
   *
   * The fenced status update runs first: it both verifies ownership and takes the row lock, so
   * the reaper (which uses SKIP LOCKED) cannot expire the lease underneath us between the check
   * and the commit. If the process dies anywhere before COMMIT, Postgres rolls back the
   * processed_orders row together with the status change; if it dies after COMMIT, the event is
   * already SUCCEEDED and will never be claimed again. UNIQUE(processed_orders.event_id) is a
   * second, independent guard.
   *
   * Returns true if this call created the processed_orders row.
   */
  async completeSuccess(ev: ClaimedEvent, hooks: CompleteHooks = {}): Promise<boolean> {
    return this.db.$transaction(async (tx) => {
      const fenced = await tx.$executeRaw`
        UPDATE webhook_events
        SET status = 'SUCCEEDED', locked_by = NULL, lease_expires_at = NULL,
            last_error = NULL, completed_at = now(), updated_at = now()
        WHERE id = ${ev.id}::uuid
          AND status = 'PROCESSING'
          AND lease_token = ${ev.leaseToken}
      `;
      if (fenced !== 1) throw new LeaseLostError(ev.eventId);

      const inserted = await tx.$executeRaw`
        INSERT INTO processed_orders (id, order_id, event_id, processed_at)
        VALUES (gen_random_uuid(), ${ev.orderId}, ${ev.eventId}, now())
        ON CONFLICT (event_id) DO NOTHING
      `;

      await hooks.afterBusinessInsert?.();

      await tx.$executeRaw`
        UPDATE processing_attempts
        SET result = 'SUCCEEDED', finished_at = now(),
            error = ${inserted === 1 ? null : 'processed_orders row already existed (idempotent no-op)'}
        WHERE id = ${ev.attemptId}::uuid
      `;
      return inserted === 1;
    });
  }

  /**
   * Records a failed attempt. Moves the event to RETRY_WAIT (with backoff) while budget remains,
   * otherwise to FAILED. Fenced exactly like completeSuccess.
   */
  async recordFailure(ev: ClaimedEvent, error: string, retryDelayMs: number): Promise<'RETRY_WAIT' | 'FAILED'> {
    return this.db.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<Array<{ status: 'RETRY_WAIT' | 'FAILED' }>>`
        UPDATE webhook_events
        SET status = CASE WHEN attempts_in_cycle >= max_attempts
                          THEN 'FAILED'::"EventStatus" ELSE 'RETRY_WAIT'::"EventStatus" END,
            next_attempt_at = now() + make_interval(secs => ${retryDelayMs}::double precision / 1000),
            completed_at = CASE WHEN attempts_in_cycle >= max_attempts THEN now() ELSE NULL END,
            locked_by = NULL, lease_expires_at = NULL,
            last_error = ${error}, updated_at = now()
        WHERE id = ${ev.id}::uuid
          AND status = 'PROCESSING'
          AND lease_token = ${ev.leaseToken}
        RETURNING status
      `;
      if (rows.length !== 1) throw new LeaseLostError(ev.eventId);
      await tx.$executeRaw`
        UPDATE processing_attempts
        SET result = 'FAILED', finished_at = now(), error = ${error}
        WHERE id = ${ev.attemptId}::uuid
      `;
      return rows[0].status;
    });
  }

  /**
   * Gives a claim back without counting it as a failure of the event (graceful shutdown).
   * The attempt is recorded as ABANDONED and the event becomes runnable immediately.
   */
  async release(ev: ClaimedEvent, reason: string): Promise<boolean> {
    return this.db.$transaction(async (tx) => {
      const n = await tx.$executeRaw`
        UPDATE webhook_events
        SET status = 'RETRY_WAIT', next_attempt_at = now(), locked_by = NULL,
            lease_expires_at = NULL, last_error = ${reason}, updated_at = now()
        WHERE id = ${ev.id}::uuid
          AND status = 'PROCESSING'
          AND lease_token = ${ev.leaseToken}
      `;
      if (n !== 1) return false;
      await tx.$executeRaw`
        UPDATE processing_attempts
        SET result = 'ABANDONED', finished_at = now(), error = ${reason}
        WHERE id = ${ev.attemptId}::uuid
      `;
      return true;
    });
  }

  /**
   * Crash recovery. Finds PROCESSING events whose lease has expired (their worker died or stopped
   * heart-beating), marks the dangling attempt ABANDONED and makes the event runnable again —
   * or FAILED if the abandoned attempt was the last one in its budget, so an event that
   * reliably kills its worker cannot loop forever.
   *
   * Safe to run from every worker at once: SKIP LOCKED means two reapers never touch the same
   * row, and rows locked by an in-flight completeSuccess are skipped.
   */
  async reapExpiredLeases(limit = 100): Promise<ReapedEvent[]> {
    const rows = await this.db.$queryRaw<
      Array<{ id: string; event_id: string; status: 'RETRY_WAIT' | 'FAILED'; previous_owner: string | null }>
    >`
      WITH expired AS (
        SELECT id, lease_token, locked_by
        FROM webhook_events
        WHERE status = 'PROCESSING' AND lease_expires_at < now()
        ORDER BY lease_expires_at
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      ),
      reaped AS (
        UPDATE webhook_events e
        SET status = CASE WHEN e.attempts_in_cycle >= e.max_attempts
                          THEN 'FAILED'::"EventStatus" ELSE 'RETRY_WAIT'::"EventStatus" END,
            completed_at = CASE WHEN e.attempts_in_cycle >= e.max_attempts THEN now() ELSE NULL END,
            next_attempt_at = now(),
            locked_by = NULL, lease_expires_at = NULL,
            last_error = 'lease expired: worker ' || expired.locked_by || ' stopped heart-beating (crashed?)',
            updated_at = now()
        FROM expired
        WHERE e.id = expired.id
        RETURNING e.id, e.event_id, e.status, expired.lease_token, expired.locked_by AS previous_owner
      ),
      abandoned AS (
        UPDATE processing_attempts a
        SET result = 'ABANDONED', finished_at = now(),
            error = 'lease expired: worker ' || reaped.previous_owner || ' stopped heart-beating (crashed?)'
        FROM reaped
        WHERE a.webhook_event_id = reaped.id
          AND a.lease_token = reaped.lease_token
          AND a.result = 'IN_PROGRESS'
      )
      SELECT id, event_id, status::text AS status, previous_owner FROM reaped
    `;
    return rows.map((r) => ({ id: r.id, eventId: r.event_id, status: r.status, lockedBy: r.previous_owner }));
  }
}
