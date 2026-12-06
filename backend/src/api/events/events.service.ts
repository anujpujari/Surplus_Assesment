import { Injectable, NotFoundException, ConflictException } from '@nestjs/common';
import { EventStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../../shared/prisma.service';
import { loadRetryConfig } from '../../shared/config';

const withAttempts = {
  attempts: { orderBy: { attemptNumber: 'asc' } },
} satisfies Prisma.WebhookEventInclude;

type EventWithAttempts = Prisma.WebhookEventGetPayload<{ include: typeof withAttempts }>;

/** BigInt is not JSON-serialisable; lease tokens are small enough to expose as numbers. */
function toDto(e: EventWithAttempts, processedEventIds: Set<string>) {
  return {
    ...e,
    leaseToken: Number(e.leaseToken),
    hasProcessedOrder: processedEventIds.has(e.eventId),
    attempts: e.attempts.map((a) => ({ ...a, leaseToken: Number(a.leaseToken) })),
  };
}

@Injectable()
export class EventsService {
  private readonly maxAttempts = loadRetryConfig().maxAttempts;

  constructor(private readonly prisma: PrismaService) {}

  async list(params: { status?: EventStatus; limit: number }) {
    const events = await this.prisma.webhookEvent.findMany({
      where: params.status ? { status: params.status } : undefined,
      orderBy: { createdAt: 'desc' },
      take: params.limit,
      include: withAttempts,
    });
    const processed = await this.processedSet(events.map((e) => e.eventId));
    return events.map((e) => toDto(e, processed));
  }

  async get(eventId: string) {
    const event = await this.prisma.webhookEvent.findUnique({ where: { eventId }, include: withAttempts });
    if (!event) throw new NotFoundException(`event ${eventId} not found`);
    const processedOrders = await this.prisma.processedOrder.findMany({ where: { eventId } });
    return { ...toDto(event, new Set(processedOrders.map((p) => p.eventId))), processedOrders };
  }

  /**
   * Manual retry of a permanently FAILED event: fresh retry budget (attempts_in_cycle = 0),
   * but attempt_count is untouched so attempt numbers keep increasing.
   * The status guard makes this atomic — two concurrent clicks cannot both succeed, and a
   * PROCESSING/SUCCEEDED event can never be reset.
   */
  async retry(eventId: string) {
    const { count } = await this.prisma.webhookEvent.updateMany({
      where: { eventId, status: 'FAILED' },
      data: {
        status: 'PENDING',
        attemptsInCycle: 0,
        maxAttempts: this.maxAttempts,
        retryGeneration: { increment: 1 },
        nextAttemptAt: new Date(0), // i.e. "runnable now", independent of clock skew
        completedAt: null,
      },
    });
    if (count === 0) {
      const exists = await this.prisma.webhookEvent.findUnique({ where: { eventId }, select: { status: true } });
      if (!exists) throw new NotFoundException(`event ${eventId} not found`);
      throw new ConflictException(`event ${eventId} is ${exists.status}; only FAILED events can be retried`);
    }
    return this.get(eventId);
  }

  async stats() {
    const [byStatus, processedOrders, attempts] = await Promise.all([
      this.prisma.webhookEvent.groupBy({ by: ['status'], _count: { _all: true } }),
      this.prisma.processedOrder.count(),
      this.prisma.processingAttempt.groupBy({ by: ['result'], _count: { _all: true } }),
    ]);
    const statuses = Object.fromEntries(Object.values(EventStatus).map((s) => [s, 0])) as Record<EventStatus, number>;
    for (const row of byStatus) statuses[row.status] = row._count._all;
    return {
      events: statuses,
      totalEvents: Object.values(statuses).reduce((a, b) => a + b, 0),
      processedOrders,
      attempts: Object.fromEntries(attempts.map((a) => [a.result, a._count._all])),
    };
  }

  private async processedSet(eventIds: string[]): Promise<Set<string>> {
    if (eventIds.length === 0) return new Set();
    const rows = await this.prisma.processedOrder.findMany({
      where: { eventId: { in: eventIds } },
      select: { eventId: true },
    });
    return new Set(rows.map((r) => r.eventId));
  }
}
