import { Inject, Injectable, Logger, Module, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { PrismaService } from '../shared/prisma.service';
import { EventQueue } from '../shared/event-queue';
import { loadWorkerConfig, WorkerConfig } from '../shared/config';
import { EventProcessor, ProcessorLogger } from './event-processor';
import { WorkerLoop } from './worker-loop';

export const WORKER_CONFIG = Symbol('WORKER_CONFIG');

function structuredLogger(workerId: string): ProcessorLogger {
  const nest = new Logger('Worker');
  const fmt = (msg: string, meta?: Record<string, unknown>) => ({ msg, workerId, ...meta });
  return {
    log: (m, meta) => nest.log(fmt(m, meta)),
    warn: (m, meta) => nest.warn(fmt(m, meta)),
    error: (m, meta) => nest.error(fmt(m, meta)),
  };
}

/**
 * Chaos switch for demos: with probability CHAOS_EXIT_AFTER_BUSINESS_INSERT the process exits
 * *inside* the success transaction, right after inserting the processed_orders row and before
 * COMMIT — the "crash after the business action" case from the brief.
 */
function chaosHooks() {
  const p = Number(process.env.CHAOS_EXIT_AFTER_BUSINESS_INSERT ?? 0);
  if (!(p > 0)) return {};
  return {
    afterBusinessInsert: () => {
      if (Math.random() < p) {
        new Logger('Chaos').warn('CHAOS: exiting after business insert, before commit');
        process.exit(137);
      }
    },
  };
}

@Injectable()
class WorkerRunner implements OnApplicationBootstrap, OnApplicationShutdown {
  private loop?: WorkerLoop;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(WORKER_CONFIG) private readonly cfg: WorkerConfig,
  ) {}

  onApplicationBootstrap(): void {
    const logger = structuredLogger(this.cfg.workerId);
    const queue = new EventQueue(this.prisma);
    const processor = new EventProcessor(queue, this.cfg, logger, chaosHooks());
    this.loop = new WorkerLoop(queue, processor, this.cfg, logger);
    this.loop.start();
  }

  async onApplicationShutdown(): Promise<void> {
    await this.loop?.shutdown();
  }
}

@Module({
  providers: [PrismaService, WorkerRunner, { provide: WORKER_CONFIG, useFactory: loadWorkerConfig }],
})
export class WorkerModule {}
