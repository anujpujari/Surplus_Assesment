import { TEST_DATABASE_URL } from './db-url';
import { PrismaClient } from '@prisma/client';
import { EventQueue } from '../src/shared/event-queue';
import { insertEventIfAbsent } from '../src/shared/ingest';
import { WorkerConfig } from '../src/shared/config';
import { ProcessorLogger } from '../src/worker/event-processor';

export function createDb(): PrismaClient {
  return new PrismaClient({ datasourceUrl: TEST_DATABASE_URL });
}

export async function resetDb(db: PrismaClient): Promise<void> {
  await db.$executeRawUnsafe('TRUNCATE processing_attempts, webhook_events, processed_orders CASCADE');
}

export function workerConfig(overrides: Partial<WorkerConfig> = {}): WorkerConfig {
  return {
    workerId: 'test-worker',
    maxAttempts: 5,
    baseRetryDelayMs: 0,
    maxRetryDelayMs: 0,
    leaseTimeoutMs: 5000,
    heartbeatIntervalMs: 1000,
    concurrency: 1,
    pollIntervalMs: 20,
    reapIntervalMs: 100,
    ...overrides,
  };
}

export const silentLogger: ProcessorLogger = { log: () => {}, warn: () => {}, error: () => {} };

let seq = 0;
export async function insertEvent(
  db: PrismaClient,
  opts: { simulate?: string; maxAttempts?: number; eventId?: string } = {},
) {
  const eventId = opts.eventId ?? `evt_test_${Date.now()}_${seq++}`;
  const orderId = `ORD-${eventId}`;
  await insertEventIfAbsent(db, {
    eventId,
    type: 'order.created',
    orderId,
    payload: { eventId, type: 'order.created', data: { orderId, simulate: opts.simulate } },
    maxAttempts: opts.maxAttempts ?? 5,
  });
  return db.webhookEvent.findUniqueOrThrow({ where: { eventId } });
}

/** Simulates "time passes beyond the lease" without sleeping. */
export async function expireLease(db: PrismaClient, id: string): Promise<void> {
  await db.$executeRaw`UPDATE webhook_events SET lease_expires_at = now() - interval '1 second' WHERE id = ${id}::uuid`;
}

export async function processedOrderCount(db: PrismaClient, eventId: string): Promise<number> {
  return db.processedOrder.count({ where: { eventId } });
}

export function queue(db: PrismaClient): EventQueue {
  return new EventQueue(db);
}
