import { BadRequestException, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { EventStatus } from '@prisma/client';
import { EventsService } from './events.service';

@Controller()
export class EventsController {
  constructor(private readonly events: EventsService) {}

  @Get('events')
  list(@Query('status') status?: string, @Query('limit') limit?: string) {
    if (status && !(status in EventStatus)) throw new BadRequestException(`unknown status ${status}`);
    const n = Math.min(Math.max(Number(limit) || 100, 1), 1000);
    return this.events.list({ status: status as EventStatus | undefined, limit: n });
  }

  @Get('events/:eventId')
  get(@Param('eventId') eventId: string) {
    return this.events.get(eventId);
  }

  @Post('events/:eventId/retry')
  @HttpCode(202)
  retry(@Param('eventId') eventId: string) {
    return this.events.retry(eventId);
  }

  @Get('stats')
  stats() {
    return this.events.stats();
  }

  @Get('health')
  health() {
    return { ok: true };
  }
}
