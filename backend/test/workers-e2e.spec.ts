import { EventQueue } from '../src/shared/event-queue';
import { EventProcessor } from '../src/worker/event-processor';
import { WorkerLoop } from '../src/worker/worker-loop';
import { abortableSleep } from '../src/shared/simulate';
import { createDb, insertEvent, resetDb, silentLogger, workerConfig } from './helpers';

describe('two worker loops against one queue', () => {
  const db = createDb();
  afterAll(() => db.$disconnect());
  beforeEach(() => resetDb(db));

  it('drive a mixed burst to terminal states with one processed order per succeeded event', async () => {
    const sims = ['ok', 'fail_then_succeed:1', 'fail_then_succeed:2', 'always_fail', 'slow:0.2', undefined];
    for (let i = 0; i < 120; i++) await insertEvent(db, { simulate: sims[i % sims.length], maxAttempts: 3 });

    const loops = ['worker-1', 'worker-2'].map((workerId) => {
      const cfg = workerConfig({ workerId, concurrency: 4, baseRetryDelayMs: 10, maxRetryDelayMs: 50 });
      const q = new EventQueue(db);
      return new WorkerLoop(q, new EventProcessor(q, cfg, silentLogger), cfg, silentLogger);
    });
    loops.forEach((l) => l.start());

    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const open = await db.webhookEvent.count({ where: { status: { notIn: ['SUCCEEDED', 'FAILED'] } } });
      if (open === 0) break;
      await abortableSleep(100);
    }
    await Promise.all(loops.map((l) => l.shutdown()));

    const succeeded = await db.webhookEvent.count({ where: { status: 'SUCCEEDED' } });
    const failed = await db.webhookEvent.count({ where: { status: 'FAILED' } });
    expect(succeeded + failed).toBe(120);
    expect(failed).toBe(20); // the always_fail ones
    expect(await db.processedOrder.count()).toBe(succeeded);

    // Both workers did real work, and no event ever had two attempts in flight at once.
    const byWorker = await db.processingAttempt.groupBy({ by: ['workerId'], _count: { _all: true } });
    expect(byWorker.map((w) => w.workerId).sort()).toEqual(['worker-1', 'worker-2']);
    const overlaps = await db.$queryRaw<Array<{ n: bigint }>>`
      SELECT count(*) AS n FROM processing_attempts a JOIN processing_attempts b
        ON a.webhook_event_id = b.webhook_event_id AND a.id <> b.id
       AND a.started_at < b.finished_at AND b.started_at < a.finished_at`;
    expect(Number(overlaps[0].n)).toBe(0);
  });
});
