import { BadRequestException, Body, Controller, HttpCode, Post } from '@nestjs/common';
import { webhookSchema } from './webhook.schema';
import { WebhooksService } from './webhooks.service';

@Controller('webhooks')
export class WebhooksController {
  constructor(private readonly webhooks: WebhooksService) {}

  /**
   * Persist, then acknowledge. Processing happens later in the workers, never in this request.
   * New and duplicate deliveries both get 202 so the sender stops redelivering.
   */
  @Post()
  @HttpCode(202)
  async receive(@Body() body: unknown) {
    const parsed = webhookSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({ message: 'invalid webhook payload', issues: parsed.error.issues });
    }
    const { duplicate } = await this.webhooks.ingest(parsed.data, body);
    return { accepted: true, eventId: parsed.data.eventId, duplicate };
  }
}
