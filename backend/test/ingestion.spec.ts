import './db-url';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/api/app.module';
import { EventQueue } from '../src/shared/event-queue';
import { EventProcessor } from '../src/worker/event-processor';
import { createDb, resetDb, silentLogger, workerConfig } from './helpers';

describe('webhook ingestion (HTTP)', () => {
  const db = createDb();
  let app: INestApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    await app.init();
  });
  afterAll(async () => {
    await app.close();
    await db.$disconnect();
  });
  beforeEach(() => resetDb(db));

  const body = (eventId: string, extra: Record<string, unknown> = {}) => ({
    eventId,
    type: 'order.created',
    data: { orderId: 'ORD-1001', customerId: 'CUS-42', ...extra },
  });

  it('50 simultaneous deliveries of one eventId store one event and produce one processed_orders row', async () => {
    const responses = await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        request(app.getHttpServer()).post('/webhooks').send(body('evt_dup', { delivery: i })),
      ),
    );

    expect(responses.every((r) => r.status === 202)).toBe(true);
    expect(responses.filter((r) => r.body.duplicate === false)).toHaveLength(1);
    expect(await db.webhookEvent.count({ where: { eventId: 'evt_dup' } })).toBe(1);

    // Let two "workers" race to process whatever is runnable.
    const queue = new EventQueue(db);
    const drain = async (workerId: string) => {
      const p = new EventProcessor(queue, workerConfig({ workerId }), silentLogger);
      for (let ev = await queue.claim(workerId, 5000); ev; ev = await queue.claim(workerId, 5000)) {
        await p.process(ev);
      }
    };
    await Promise.all([drain('w1'), drain('w2')]);

    expect(await db.processedOrder.count({ where: { eventId: 'evt_dup' } })).toBe(1);
    expect(await db.processingAttempt.count()).toBe(1);
  });

  it('keeps the first payload when an eventId is redelivered with different data', async () => {
    await request(app.getHttpServer()).post('/webhooks').send(body('evt_first', { version: 'first' })).expect(202);
    const second = await request(app.getHttpServer())
      .post('/webhooks')
      .send({ ...body('evt_first', { version: 'second' }), type: 'order.updated' })
      .expect(202);

    expect(second.body.duplicate).toBe(true);
    const stored = await db.webhookEvent.findUniqueOrThrow({ where: { eventId: 'evt_first' } });
    expect(stored.type).toBe('order.created');
    expect((stored.payload as any).data.version).toBe('first');
  });

  it('rejects malformed payloads and unknown simulate values with 400', async () => {
    await request(app.getHttpServer()).post('/webhooks').send({ type: 'x' }).expect(400);
    await request(app.getHttpServer()).post('/webhooks').send(body('evt_bad', { simulate: 'explode' })).expect(400);
    expect(await db.webhookEvent.count()).toBe(0);
  });

  it('manual retry is only allowed for FAILED events', async () => {
    await request(app.getHttpServer()).post('/webhooks').send(body('evt_pending')).expect(202);
    await request(app.getHttpServer()).post('/events/evt_pending/retry').expect(409);
    await request(app.getHttpServer()).post('/events/nope/retry').expect(404);
  });
});
