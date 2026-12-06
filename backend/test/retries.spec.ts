import { EventQueue } from '../src/shared/event-queue';
import { EventProcessor } from '../src/worker/event-processor';
import { createDb, insertEvent, processedOrderCount, resetDb, silentLogger, workerConfig } from './helpers';

describe('retries, permanent failure and manual retry', () => {
  const db = createDb();
  const q = new EventQueue(db);
  const processor = new EventProcessor(q, workerConfig({ baseRetryDelayMs: 0 }), silentLogger);
  afterAll(() => db.$disconnect());
  beforeEach(() => resetDb(db));

  /** Claim-and-process until nothing is runnable (backoff is 0 in these tests). */
  async function drain(): Promise<void> {
    for (let ev = await q.claim('w1', 5000); ev; ev = await q.claim('w1', 5000)) await processor.process(ev);
  }
  const attempts = (id: string) =>
    db.processingAttempt.findMany({ where: { webhookEventId: id }, orderBy: { attemptNumber: 'asc' } });

  it('fail_then_succeed:2 fails twice, then succeeds with exactly one processed order', async () => {
    const ev = await insertEvent(db, { simulate: 'fail_then_succeed:2', maxAttempts: 5 });
    await drain();

    const final = await db.webhookEvent.findUniqueOrThrow({ where: { id: ev.id } });
    expect(final.status).toBe('SUCCEEDED');
    expect((await attempts(ev.id)).map((a) => [a.attemptNumber, a.result])).toEqual([
      [1, 'FAILED'],
      [2, 'FAILED'],
      [3, 'SUCCEEDED'],
    ]);
    expect(await processedOrderCount(db, ev.eventId)).toBe(1);
  });

  it('a failure count above the cap stops at max attempts and is marked FAILED', async () => {
    const ev = await insertEvent(db, { simulate: 'fail_then_succeed:10', maxAttempts: 3 });
    await drain();

    const final = await db.webhookEvent.findUniqueOrThrow({ where: { id: ev.id } });
    expect(final.status).toBe('FAILED');
    expect(final.attemptCount).toBe(3);
    expect((await attempts(ev.id)).map((a) => a.result)).toEqual(['FAILED', 'FAILED', 'FAILED']);
    expect(await processedOrderCount(db, ev.eventId)).toBe(0);
  });

  it('schedules retries with backoff instead of retrying immediately', async () => {
    const slowBackoff = new EventProcessor(q, workerConfig({ baseRetryDelayMs: 60_000, maxRetryDelayMs: 60_000 }), silentLogger);
    const ev = await insertEvent(db, { simulate: 'always_fail' });
    await slowBackoff.process((await q.claim('w1', 5000))!);

    const row = await db.webhookEvent.findUniqueOrThrow({ where: { id: ev.id } });
    expect(row.status).toBe('RETRY_WAIT');
    expect(row.nextAttemptAt.getTime()).toBeGreaterThan(Date.now() + 30_000);
    expect(await q.claim('w1', 5000)).toBeNull();
  });

  it('manual retry gives a fresh budget while attempt numbers keep increasing', async () => {
    const ev = await insertEvent(db, { simulate: 'fail_then_succeed:4', maxAttempts: 3 });
    await drain();
    expect((await db.webhookEvent.findUniqueOrThrow({ where: { id: ev.id } })).status).toBe('FAILED');

    // Same operation the API endpoint performs.
    const { count } = await db.webhookEvent.updateMany({
      where: { id: ev.id, status: 'FAILED' },
      data: { status: 'PENDING', attemptsInCycle: 0, retryGeneration: { increment: 1 }, nextAttemptAt: new Date(0) },
    });
    expect(count).toBe(1);
    await drain();

    const final = await db.webhookEvent.findUniqueOrThrow({ where: { id: ev.id } });
    expect(final.status).toBe('SUCCEEDED');
    expect((await attempts(ev.id)).map((a) => [a.attemptNumber, a.retryGeneration, a.result])).toEqual([
      [1, 0, 'FAILED'],
      [2, 0, 'FAILED'],
      [3, 0, 'FAILED'],
      [4, 1, 'FAILED'],
      [5, 1, 'SUCCEEDED'],
    ]);
    expect(await processedOrderCount(db, ev.eventId)).toBe(1);
  });
});
