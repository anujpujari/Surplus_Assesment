import { ClaimedEvent, CompleteHooks, EventQueue, LeaseLostError } from '../shared/event-queue';
import { WorkerConfig } from '../shared/config';
import { retryDelayMs } from '../shared/backoff';
import { parseSimulation, runSimulation } from '../shared/simulate';

export type Outcome = 'SUCCEEDED' | 'RETRY_WAIT' | 'FAILED' | 'LEASE_LOST' | 'RELEASED' | 'ERROR';

export interface ProcessorLogger {
  log(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

class ShutdownError extends Error {
  constructor() {
    super('worker shutting down');
    this.name = 'ShutdownError';
  }
}

/**
 * Processes one claimed event:
 *  1. starts a heartbeat that keeps extending the lease while this process is alive
 *     (so slow:N with N > lease timeout is never reclaimed from a healthy worker),
 *  2. runs the simulated work,
 *  3. commits the outcome with a write fenced by the lease token.
 * If the heartbeat discovers the lease was lost, the in-flight work is aborted and nothing is written.
 */
export class EventProcessor {
  constructor(
    private readonly queue: EventQueue,
    private readonly cfg: WorkerConfig,
    private readonly logger: ProcessorLogger,
    private readonly hooks: CompleteHooks = {},
  ) {}

  async process(ev: ClaimedEvent, shutdown?: AbortSignal): Promise<Outcome> {
    const meta = { eventId: ev.eventId, attempt: ev.attemptNumber, leaseToken: ev.leaseToken.toString() };
    const work = new AbortController();
    let leaseLost = false;

    const onShutdown = () => work.abort(new ShutdownError());
    shutdown?.addEventListener('abort', onShutdown, { once: true });

    const heartbeat = setInterval(() => {
      this.queue
        .heartbeat(ev, this.cfg.leaseTimeoutMs)
        .then((stillOwner) => {
          if (!stillOwner && !leaseLost) {
            leaseLost = true;
            work.abort(new LeaseLostError(ev.eventId));
          }
        })
        // A transient DB error is not proof the lease is gone; keep trying until it expires.
        .catch((err) => this.logger.warn('heartbeat failed', { ...meta, err: String(err) }));
    }, this.cfg.heartbeatIntervalMs);

    try {
      const data = (ev.payload as { data?: { simulate?: unknown } } | null)?.data;
      const sim = parseSimulation(data?.simulate);
      if (!sim) throw new Error(`unsupported simulate value: ${JSON.stringify(data?.simulate)}`);

      this.logger.log('processing', { ...meta, simulate: sim });
      await runSimulation(sim, ev.attemptNumber, work.signal);
      if (leaseLost) throw new LeaseLostError(ev.eventId);

      clearInterval(heartbeat);
      const created = await this.queue.completeSuccess(ev, this.hooks);
      this.logger.log('succeeded', { ...meta, createdProcessedOrder: created });
      return 'SUCCEEDED';
    } catch (err) {
      clearInterval(heartbeat);
      if (err instanceof LeaseLostError || leaseLost) {
        // Someone else owns the event now (or the reaper recorded our attempt as abandoned).
        // Writing anything here would clobber the new owner's state, so we just walk away.
        this.logger.warn('lease lost; discarding result', meta);
        return 'LEASE_LOST';
      }
      if (err instanceof ShutdownError) {
        const released = await this.queue.release(ev, 'released: worker shutting down').catch(() => false);
        this.logger.warn('released claim on shutdown', { ...meta, released });
        return 'RELEASED';
      }
      const message = err instanceof Error ? err.message : String(err);
      try {
        const delay = retryDelayMs(ev.attemptsInCycle, this.cfg);
        const status = await this.queue.recordFailure(ev, message, delay);
        this.logger.warn(status === 'FAILED' ? 'failed permanently' : 'failed; will retry', {
          ...meta,
          error: message,
          attemptsInCycle: ev.attemptsInCycle,
          maxAttempts: ev.maxAttempts,
          ...(status === 'RETRY_WAIT' ? { retryInMs: delay } : {}),
        });
        return status;
      } catch (writeErr) {
        if (writeErr instanceof LeaseLostError) {
          this.logger.warn('lease lost before failure could be recorded', meta);
          return 'LEASE_LOST';
        }
        // Could not record the outcome (e.g. DB down). The lease will expire and the reaper
        // will make the event runnable again, so the system still converges.
        this.logger.error('could not record outcome; lease will expire', { ...meta, err: String(writeErr) });
        return 'ERROR';
      }
    } finally {
      clearInterval(heartbeat);
      shutdown?.removeEventListener('abort', onShutdown);
    }
  }
}
