import Link from 'next/link';
import { Attempt, EventStatus, fetchEvents, fetchStats, WebhookEvent } from './api';
import { AutoRefresh, RetryButton } from './client';

export const dynamic = 'force-dynamic';

const STATUSES: EventStatus[] = ['PENDING', 'PROCESSING', 'RETRY_WAIT', 'SUCCEEDED', 'FAILED'];

function time(iso: string | null) {
  return iso ? new Date(iso).toISOString().slice(11, 23) : '—';
}

function duration(a: Attempt) {
  if (!a.finishedAt) return 'running';
  return `${((new Date(a.finishedAt).getTime() - new Date(a.startedAt).getTime()) / 1000).toFixed(2)}s`;
}

export default async function Page({ searchParams }: { searchParams: Promise<{ status?: string }> }) {
  const { status } = await searchParams;
  let events: WebhookEvent[] = [];
  let stats;
  let error: string | null = null;
  try {
    [events, stats] = await Promise.all([fetchEvents(status, 200), fetchStats()]);
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }

  return (
    <main>
      <header>
        <h1>Webhook Processor — Operations</h1>
        <AutoRefresh />
      </header>

      {error && <p className="err">API unavailable: {error}</p>}

      {stats && (
        <section className="stats">
          <Link href="/" className={!status ? 'chip active' : 'chip'}>
            ALL <b>{stats.totalEvents}</b>
          </Link>
          {STATUSES.map((s) => (
            <Link key={s} href={`/?status=${s}`} className={`chip s-${s} ${status === s ? 'active' : ''}`}>
              {s} <b>{stats.events[s]}</b>
            </Link>
          ))}
          <span className="chip">
            processed_orders <b>{stats.processedOrders}</b>
          </span>
          <span className="chip muted">
            attempts:{' '}
            {Object.entries(stats.attempts)
              .map(([k, v]) => `${k.toLowerCase()} ${v}`)
              .join(' · ') || 'none'}
          </span>
        </section>
      )}

      <p className="muted">
        Showing the {events.length} most recent events{status ? ` with status ${status}` : ''}. Click a row for its
        attempt history.
      </p>

      <table className="events">
        <thead>
          <tr>
            <th>Event</th>
            <th>Simulate</th>
            <th>Status</th>
            <th>Attempts (budget)</th>
            <th>Owner / lease</th>
            <th>Order row</th>
            <th>Last error</th>
            <th>Received</th>
            <th />
          </tr>
        </thead>
        {events.map((e) => (
          <tbody key={e.id}>
            <tr>
              <td colSpan={9} className="rowwrap">
                <details>
                  <summary>
                    <span className="mono">{e.eventId}</span>
                    <span className="mono muted">{e.payload?.data?.simulate ?? 'ok'}</span>
                    <span className={`badge s-${e.status}`}>{e.status}</span>
                    <span>
                      {e.attemptCount} total · {e.attemptsInCycle}/{e.maxAttempts}
                      {e.retryGeneration > 0 && <span className="muted"> · manual retries {e.retryGeneration}</span>}
                    </span>
                    <span className="mono">
                      {e.lockedBy ? `${e.lockedBy} #${e.leaseToken} until ${time(e.leaseExpiresAt)}` : '—'}
                    </span>
                    <span>{e.hasProcessedOrder ? '✓' : '—'}</span>
                    <span className="err small">{e.lastError ?? ''}</span>
                    <span className="mono muted">{time(e.createdAt)}</span>
                    <span>{e.status === 'FAILED' && <RetryButton eventId={e.eventId} />}</span>
                  </summary>
                  <table className="attempts">
                    <thead>
                      <tr>
                        <th>#</th>
                        <th>Gen</th>
                        <th>Worker</th>
                        <th>Lease token</th>
                        <th>Started</th>
                        <th>Finished</th>
                        <th>Took</th>
                        <th>Result</th>
                        <th>Error</th>
                      </tr>
                    </thead>
                    <tbody>
                      {e.attempts.map((a) => (
                        <tr key={a.id}>
                          <td>{a.attemptNumber}</td>
                          <td>{a.retryGeneration}</td>
                          <td className="mono">{a.workerId}</td>
                          <td>{a.leaseToken}</td>
                          <td className="mono">{time(a.startedAt)}</td>
                          <td className="mono">{time(a.finishedAt)}</td>
                          <td>{duration(a)}</td>
                          <td>
                            <span className={`badge r-${a.result}`}>{a.result}</span>
                          </td>
                          <td className="err small">{a.error ?? ''}</td>
                        </tr>
                      ))}
                      {e.attempts.length === 0 && (
                        <tr>
                          <td colSpan={9} className="muted">
                            No attempts yet.
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </details>
              </td>
            </tr>
          </tbody>
        ))}
      </table>
    </main>
  );
}
