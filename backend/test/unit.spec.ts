import { parseSimulation, runSimulation, SimulatedFailure } from '../src/shared/simulate';
import { retryDelayMs } from '../src/shared/backoff';

describe('simulate contract', () => {
  const signal = new AbortController().signal;

  it('parses all four values and defaults to ok', () => {
    expect(parseSimulation(undefined)).toEqual({ kind: 'ok' });
    expect(parseSimulation('ok')).toEqual({ kind: 'ok' });
    expect(parseSimulation('always_fail')).toEqual({ kind: 'always_fail' });
    expect(parseSimulation('fail_then_succeed:12')).toEqual({ kind: 'fail_then_succeed', failures: 12 });
    expect(parseSimulation('slow:90')).toEqual({ kind: 'slow', seconds: 90 });
    expect(parseSimulation('explode')).toBeNull();
    expect(parseSimulation('slow:-1')).toBeNull();
  });

  it('fail_then_succeed:N fails attempts 1..N by global attempt number', async () => {
    const sim = parseSimulation('fail_then_succeed:2')!;
    await expect(runSimulation(sim, 1, signal)).rejects.toBeInstanceOf(SimulatedFailure);
    await expect(runSimulation(sim, 2, signal)).rejects.toBeInstanceOf(SimulatedFailure);
    await expect(runSimulation(sim, 3, signal)).resolves.toBeUndefined();
  });

  it('slow:N can be aborted (lease lost / shutdown)', async () => {
    const ac = new AbortController();
    const run = runSimulation({ kind: 'slow', seconds: 60 }, 1, ac.signal);
    ac.abort(new Error('lease lost'));
    await expect(run).rejects.toThrow('lease lost');
  });
});

describe('exponential backoff', () => {
  const cfg = { baseRetryDelayMs: 2000, maxRetryDelayMs: 30000 };
  const noJitter = () => 0.5; // jitter factor exactly 1.0

  it('doubles per failed attempt and caps at the maximum', () => {
    expect([1, 2, 3, 4, 5, 6].map((n) => retryDelayMs(n, cfg, noJitter))).toEqual([
      2000, 4000, 8000, 16000, 30000, 30000,
    ]);
  });

  it('applies bounded jitter', () => {
    expect(retryDelayMs(2, cfg, () => 0)).toBe(3200);
    expect(retryDelayMs(2, cfg, () => 1)).toBe(4800);
    expect(retryDelayMs(10, cfg, () => 1)).toBe(30000);
  });
});
