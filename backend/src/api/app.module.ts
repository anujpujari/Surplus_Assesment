import { Module } from '@nestjs/common';
import { PrismaService } from '../shared/prisma.service';
import { WebhooksController } from './webhooks/webhooks.controller';
import { WebhooksService } from './webhooks/webhooks.service';
import { EventsController } from './events/events.controller';
import { EventsService } from './events/events.service';

@Module({
  controllers: [WebhooksController, EventsController],
  providers: [PrismaService, WebhooksService, EventsService],
})
export class AppModule {}
