import { EventQueue } from '../shared/event-queue';
import { WorkerConfig } from '../shared/config';
import { abortableSleep } from '../shared/simulate';
import { EventProcessor, ProcessorLogger } from './event-processor';

/**
 * Polling loop: keeps up to `concurrency` events in flight, claims more as slots free up,
 * and periodically reaps expired leases (crash recovery).
 */
export class WorkerLoop {
  private readonly stop = new AbortController();
  private readonly inFlight = new Set<Promise<unknown>>();
  private loopDone?: Promise<void>;
  private reaper?: NodeJS.Timeout;

  constructor(
    private readonly queue: EventQueue,
    private readonly processor: EventProcessor,
    private readonly cfg: WorkerConfig,
    private readonly logger: ProcessorLogger,
  ) {}

  start(): void {
    this.logger.log('worker started', {
      workerId: this.cfg.workerId,
      concurrency: this.cfg.concurrency,
      leaseTimeoutMs: this.cfg.leaseTimeoutMs,
      heartbeatIntervalMs: this.cfg.heartbeatIntervalMs,
      maxAttempts: this.cfg.maxAttempts,
    });
    this.reaper = setInterval(() => void this.reapOnce(), this.cfg.reapIntervalMs);
    this.loopDone = this.run();
  }

  async reapOnce(): Promise<void> {
    try {
      const reaped = await this.queue.reapExpiredLeases();
      for (const r of reaped) {
        this.logger.warn('recovered expired lease', {
          eventId: r.eventId,
          previousOwner: r.lockedBy,
          newStatus: r.status,
          reapedBy: this.cfg.workerId,
        });
      }
    } catch (err) {
      this.logger.error('reaper failed', { err: String(err) });
    }
  }

  private async run(): Promise<void> {
    const signal = this.stop.signal;
    while (!signal.aborted) {
      if (this.inFlight.size >= this.cfg.concurrency) {
        await Promise.race(this.inFlight);
        continue;
      }
      let claimed;
      try {
        claimed = await this.queue.claim(this.cfg.workerId, this.cfg.leaseTimeoutMs);
      } catch (err) {
        this.logger.error('claim failed', { err: String(err) });
        await abortableSleep(this.cfg.pollIntervalMs * 4, signal).catch(() => undefined);
        continue;
      }
      if (!claimed) {
        await abortableSleep(this.cfg.pollIntervalMs, signal).catch(() => undefined);
        continue;
      }
      const job = this.processor
        .process(claimed, signal)
        .catch((err) => this.logger.error('unexpected processor error', { err: String(err) }))
        .finally(() => this.inFlight.delete(job));
      this.inFlight.add(job);
    }
  }

  /** Graceful shutdown: stop claiming, abort in-flight work and hand claims back. */
  async shutdown(): Promise<void> {
    this.logger.log('worker stopping', { inFlight: this.inFlight.size });
    clearInterval(this.reaper);
    this.stop.abort();
    await this.loopDone;
    await Promise.allSettled([...this.inFlight]);
  }
}
