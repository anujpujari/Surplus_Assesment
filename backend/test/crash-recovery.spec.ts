import { EventQueue, LeaseLostError } from '../src/shared/event-queue';
import { EventProcessor } from '../src/worker/event-processor';
import { abortableSleep } from '../src/shared/simulate';
import { createDb, expireLease, insertEvent, processedOrderCount, resetDb, silentLogger, workerConfig } from './helpers';

describe('crash recovery: leases, reaping and fencing', () => {
  const db = createDb();
  const q = new EventQueue(db);
  afterAll(() => db.$disconnect());
  beforeEach(() => resetDb(db));

  it('a crashed worker\'s event is reaped, reclaimed by another worker, and the stale worker is fenced off', async () => {
    const ev = await insertEvent(db, { simulate: 'slow:30' });

    // worker-1 claims, then "crashes": it never heartbeats again.
    const stale = (await q.claim('worker-1', 5000))!;
    expect(stale.leaseToken).toBe(1n);
    expect(await q.reapExpiredLeases()).toHaveLength(0); // lease still valid: nothing to reap

    await expireLease(db, ev.id);
    const reaped = await q.reapExpiredLeases();
    expect(reaped).toEqual([expect.objectContaining({ eventId: ev.eventId, status: 'RETRY_WAIT', lockedBy: 'worker-1' })]);

    const fresh = (await q.claim('worker-2', 5000))!;
    expect(fresh.eventId).toBe(ev.eventId);
    expect(fresh.leaseToken).toBe(2n);
    expect(fresh.attemptNumber).toBe(2);

    // worker-1 wakes up (GC pause, network partition...) and tries to commit: rejected.
    await expect(q.completeSuccess(stale)).rejects.toBeInstanceOf(LeaseLostError);
    await expect(q.heartbeat(stale, 5000)).resolves.toBe(false);
    await expect(q.recordFailure(stale, 'late failure', 0)).rejects.toBeInstanceOf(LeaseLostError);

    expect(await q.completeSuccess(fresh)).toBe(true);
    expect(await processedOrderCount(db, ev.eventId)).toBe(1);

    const attempts = await db.processingAttempt.findMany({ where: { webhookEventId: ev.id }, orderBy: { attemptNumber: 'asc' } });
    expect(attempts.map((a) => [a.attemptNumber, a.workerId, a.result])).toEqual([
      [1, 'worker-1', 'ABANDONED'],
      [2, 'worker-2', 'SUCCEEDED'],
    ]);
  });

  it('a crash after the business insert but before commit leaves no processed order; recovery writes exactly one', async () => {
    const ev = await insertEvent(db);
    const first = (await q.claim('worker-1', 5000))!;

    // Simulate the process dying inside the success transaction, after INSERT INTO processed_orders.
    await expect(
      q.completeSuccess(first, {
        afterBusinessInsert: () => {
          throw new Error('SIGKILL');
        },
      }),
    ).rejects.toThrow('SIGKILL');

    expect(await processedOrderCount(db, ev.eventId)).toBe(0); // rolled back with the status change
    expect((await db.webhookEvent.findUniqueOrThrow({ where: { id: ev.id } })).status).toBe('PROCESSING');

    await expireLease(db, ev.id);
    await q.reapExpiredLeases();
    const second = (await q.claim('worker-2', 5000))!;
    expect(await q.completeSuccess(second)).toBe(true);
    expect(await processedOrderCount(db, ev.eventId)).toBe(1);
  });

  it('even if a processed_orders row already exists, recovery does not create a second one', async () => {
    const ev = await insertEvent(db);
    // Defence in depth: pretend some earlier path already wrote the business record.
    await db.processedOrder.create({ data: { orderId: ev.orderId, eventId: ev.eventId } });

    const claimed = (await q.claim('worker-1', 5000))!;
    expect(await q.completeSuccess(claimed)).toBe(false);
    expect(await processedOrderCount(db, ev.eventId)).toBe(1);
    expect((await db.webhookEvent.findUniqueOrThrow({ where: { id: ev.id } })).status).toBe('SUCCEEDED');
  });

  it('heartbeats keep a slow:N event (N > lease timeout) owned by a live worker', async () => {
    const ev = await insertEvent(db, { simulate: 'slow:3' });
    const cfg = workerConfig({ workerId: 'worker-1', leaseTimeoutMs: 1000, heartbeatIntervalMs: 250 });
    const processor = new EventProcessor(q, cfg, silentLogger);

    const claimed = (await q.claim('worker-1', cfg.leaseTimeoutMs))!;
    const run = processor.process(claimed);

    // Meanwhile another worker keeps reaping and trying to claim for 3 seconds.
    let stolen = false;
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      await q.reapExpiredLeases();
      if (await q.claim('worker-2', 1000)) stolen = true;
      await abortableSleep(100);
    }

    expect(await run).toBe('SUCCEEDED');
    expect(stolen).toBe(false);
    expect(await db.processingAttempt.count({ where: { webhookEventId: ev.id } })).toBe(1);
    expect(await processedOrderCount(db, ev.eventId)).toBe(1);
  });

  it('a worker that loses its lease mid-flight aborts and writes nothing', async () => {
    const ev = await insertEvent(db, { simulate: 'slow:30' });
    const cfg = workerConfig({ workerId: 'worker-1', leaseTimeoutMs: 1000, heartbeatIntervalMs: 200 });
    const stale = (await q.claim('worker-1', cfg.leaseTimeoutMs))!;
    const run = new EventProcessor(q, cfg, silentLogger).process(stale);

    // Lease is taken over (as if worker-1 had been paused past its lease).
    await expireLease(db, ev.id);
    await q.reapExpiredLeases();
    const fresh = (await q.claim('worker-2', 30000))!;

    expect(await run).toBe('LEASE_LOST'); // next heartbeat notices and aborts the slow work
    expect(await q.completeSuccess(fresh)).toBe(true);
    expect(await processedOrderCount(db, ev.eventId)).toBe(1);
  });

  it('an event that keeps crashing its worker stops at the retry budget instead of looping forever', async () => {
    const ev = await insertEvent(db, { simulate: 'slow:60', maxAttempts: 2 });
    for (let i = 0; i < 2; i++) {
      expect(await q.claim(`worker-${i}`, 5000)).not.toBeNull();
      await expireLease(db, ev.id);
      await q.reapExpiredLeases();
    }
    const final = await db.webhookEvent.findUniqueOrThrow({ where: { id: ev.id } });
    expect(final.status).toBe('FAILED');
    expect(final.lastError).toMatch(/lease expired/);
    expect(await q.claim('worker-9', 5000)).toBeNull();
  });
});
