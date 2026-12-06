import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../shared/prisma.service';
import { loadRetryConfig } from '../../shared/config';
import { insertEventIfAbsent } from '../../shared/ingest';
import { WebhookBody } from './webhook.schema';

@Injectable()
export class WebhooksService {
  private readonly maxAttempts = loadRetryConfig().maxAttempts;

  constructor(private readonly prisma: PrismaService) {}

  async ingest(body: WebhookBody, raw: unknown): Promise<{ duplicate: boolean }> {
    const stored = await insertEventIfAbsent(this.prisma, {
      eventId: body.eventId,
      type: body.type,
      orderId: String(body.data.orderId),
      payload: raw,
      maxAttempts: this.maxAttempts,
    });
    return { duplicate: !stored };
  }
}
