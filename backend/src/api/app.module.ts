import { Module } from '@nestjs/common';
import { PrismaService } from '../shared/prisma.service';
import { WebhooksController } from './webhooks/webhooks.controller';
import { WebhooksService } from './webhooks/webhooks.service';

@Module({
  controllers: [WebhooksController],
  providers: [PrismaService, WebhooksService],
})
export class AppModule {}
