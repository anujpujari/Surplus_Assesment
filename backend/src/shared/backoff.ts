import { RetryConfig } from './config';

/**
 * Exponential backoff with +/-20% jitter:
 *   delay = min(base * 2^(failedAttemptsInCycle - 1), max)
 * Jitter spreads out events that failed together so they don't retry in lock-step.
 */
export function retryDelayMs(
  failedAttemptsInCycle: number,
  cfg: Pick<RetryConfig, 'baseRetryDelayMs' | 'maxRetryDelayMs'>,
  random: () => number = Math.random,
): number {
  const exp = Math.max(0, failedAttemptsInCycle - 1);
  const raw = Math.min(cfg.baseRetryDelayMs * 2 ** Math.min(exp, 30), cfg.maxRetryDelayMs);
  const jitter = 0.8 + random() * 0.4;
  return Math.min(Math.round(raw * jitter), cfg.maxRetryDelayMs);
}
