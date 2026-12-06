import { PrismaClient } from '@prisma/client';

export interface NewEvent {
  eventId: string;
  type: string;
  orderId: string;
  payload: unknown;
  maxAttempts: number;
}

/**
 * Idempotent insert: INSERT ... ON CONFLICT (event_id) DO NOTHING.
 * The unique index picks the winner atomically, even for simultaneous deliveries, and a later
 * delivery with a different payload never overwrites the first. (A "SELECT, then INSERT if
 * missing" check would race: two requests can both see "not found".)
 *
 * Written in SQL rather than via the Prisma client so that created_at / next_attempt_at come
 * from the database clock — the same clock the claim query compares against.
 *
 * Returns true if this call stored the event, false if it was a duplicate.
 */
export async function insertEventIfAbsent(db: PrismaClient, e: NewEvent): Promise<boolean> {
  const rows = await db.$queryRaw<Array<{ id: string }>>`
    INSERT INTO webhook_events (id, event_id, type, order_id, payload, max_attempts, updated_at)
    VALUES (gen_random_uuid(), ${e.eventId}, ${e.type}, ${e.orderId}, ${JSON.stringify(e.payload)}::jsonb,
            ${e.maxAttempts}, now())
    ON CONFLICT (event_id) DO NOTHING
    RETURNING id
  `;
  return rows.length === 1;
}
