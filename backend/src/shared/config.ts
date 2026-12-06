/**
 * All tunables come from the environment so the same image can be configured per container.
 * Values are validated once at start-up; a bad value fails fast instead of misbehaving later.
 */
function int(name: string, fallback: number, min = 0): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min) {
    throw new Error(`Invalid ${name}=${raw}: expected an integer >= ${min}`);
  }
  return n;
}

export interface RetryConfig {
  /** Attempts per retry budget (the first attempt counts). */
  maxAttempts: number;
  baseRetryDelayMs: number;
  maxRetryDelayMs: number;
}

export interface WorkerConfig extends RetryConfig {
  workerId: string;
  /** How long a claim is valid without a heartbeat. */
  leaseTimeoutMs: number;
  /** How often a live worker extends its lease. Must be well below leaseTimeoutMs. */
  heartbeatIntervalMs: number;
  /** Events processed concurrently inside one worker process. */
  concurrency: number;
  /** Sleep between polls when the queue is empty. */
  pollIntervalMs: number;
  /** How often the worker looks for expired leases. */
  reapIntervalMs: number;
}

export function loadRetryConfig(): RetryConfig {
  return {
    maxAttempts: int('MAX_ATTEMPTS', 5, 1),
    baseRetryDelayMs: int('BASE_RETRY_DELAY_MS', 2000),
    maxRetryDelayMs: int('MAX_RETRY_DELAY_MS', 30000),
  };
}

export function loadWorkerConfig(): WorkerConfig {
  const leaseTimeoutMs = int('LEASE_TIMEOUT_MS', 15000, 1000);
  const heartbeatIntervalMs = int('HEARTBEAT_INTERVAL_MS', Math.floor(leaseTimeoutMs / 3), 100);
  if (heartbeatIntervalMs * 2 > leaseTimeoutMs) {
    throw new Error('HEARTBEAT_INTERVAL_MS must be at most half of LEASE_TIMEOUT_MS');
  }
  return {
    ...loadRetryConfig(),
    workerId: process.env.WORKER_ID || `worker-${process.pid}`,
    leaseTimeoutMs,
    heartbeatIntervalMs,
    concurrency: int('WORKER_CONCURRENCY', 2, 1),
    pollIntervalMs: int('POLL_INTERVAL_MS', 500, 10),
    reapIntervalMs: int('REAP_INTERVAL_MS', 2000, 100),
  };
}
