import { createDb, insertEvent, queue, resetDb } from './helpers';

describe('atomic claiming (FOR UPDATE SKIP LOCKED)', () => {
  const db = createDb();
  afterAll(() => db.$disconnect());
  beforeEach(() => resetDb(db));

  it('20 concurrent claimers never claim the same event twice', async () => {
    const N = 60;
    for (let i = 0; i < N; i++) await insertEvent(db);
    const q = queue(db);

    const claimedBy = new Map<string, string[]>();
    const claimer = async (workerId: string) => {
      for (;;) {
        const ev = await q.claim(workerId, 30000);
        if (!ev) return;
        claimedBy.set(ev.eventId, [...(claimedBy.get(ev.eventId) ?? []), workerId]);
      }
    };
    await Promise.all(Array.from({ length: 20 }, (_, i) => claimer(`w${i}`)));

    expect(claimedBy.size).toBe(N);
    for (const owners of claimedBy.values()) expect(owners).toHaveLength(1);
    expect(await db.webhookEvent.count({ where: { status: 'PROCESSING' } })).toBe(N);
    expect(await db.processingAttempt.count()).toBe(N);
  });

  it('does not claim events whose retry time has not arrived', async () => {
    const ev = await insertEvent(db);
    await db.webhookEvent.update({
      where: { id: ev.id },
      data: { status: 'RETRY_WAIT', nextAttemptAt: new Date(Date.now() + 60_000) },
    });
    expect(await queue(db).claim('w1', 1000)).toBeNull();
  });
});
