/**
 * The failure-simulation contract from the brief.
 * `fail_then_succeed:N` is evaluated against the *global* attempt number, so it keeps working
 * across manual retries (attempt numbers never reset).
 */
export type Simulation =
  | { kind: 'ok' }
  | { kind: 'fail_then_succeed'; failures: number }
  | { kind: 'always_fail' }
  | { kind: 'slow'; seconds: number };

const PATTERN = /^(ok|always_fail|fail_then_succeed:(\d+)|slow:(\d+(?:\.\d+)?))$/;

/** Returns null for a value that does not match the contract. */
export function parseSimulation(value: unknown): Simulation | null {
  if (value === undefined || value === null) return { kind: 'ok' };
  if (typeof value !== 'string') return null;
  const m = PATTERN.exec(value.trim());
  if (!m) return null;
  if (m[1] === 'ok') return { kind: 'ok' };
  if (m[1] === 'always_fail') return { kind: 'always_fail' };
  if (m[2] !== undefined) return { kind: 'fail_then_succeed', failures: Number(m[2]) };
  return { kind: 'slow', seconds: Number(m[3]) };
}

export class SimulatedFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SimulatedFailure';
  }
}

/**
 * Runs the simulated "downstream" part of the work. Throws SimulatedFailure to fail the attempt.
 * `signal` aborts a slow run when the worker loses its lease or shuts down.
 */
export async function runSimulation(
  sim: Simulation,
  attemptNumber: number,
  signal: AbortSignal,
): Promise<void> {
  switch (sim.kind) {
    case 'ok':
      return;
    case 'always_fail':
      throw new SimulatedFailure('simulated permanent failure (always_fail)');
    case 'fail_then_succeed':
      if (attemptNumber <= sim.failures) {
        throw new SimulatedFailure(
          `simulated failure ${attemptNumber}/${sim.failures} (fail_then_succeed:${sim.failures})`,
        );
      }
      return;
    case 'slow':
      await abortableSleep(sim.seconds * 1000, signal);
      return;
  }
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
