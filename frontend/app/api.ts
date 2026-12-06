import 'server-only';

/**
 * The dashboard talks to the NestJS API from the Next.js server (server components and server
 * actions), so the browser never needs CORS or the API's address.
 */
const API = process.env.API_INTERNAL_URL ?? 'http://localhost:3000';

export type EventStatus = 'PENDING' | 'PROCESSING' | 'RETRY_WAIT' | 'SUCCEEDED' | 'FAILED';

export interface Attempt {
  id: string;
  attemptNumber: number;
  retryGeneration: number;
  workerId: string;
  leaseToken: number;
  result: 'IN_PROGRESS' | 'SUCCEEDED' | 'FAILED' | 'ABANDONED';
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface WebhookEvent {
  id: string;
  eventId: string;
  type: string;
  orderId: string;
  payload: { data?: { simulate?: string } };
  status: EventStatus;
  attemptCount: number;
  attemptsInCycle: number;
  maxAttempts: number;
  retryGeneration: number;
  nextAttemptAt: string;
  lockedBy: string | null;
  leaseExpiresAt: string | null;
  leaseToken: number;
  lastError: string | null;
  createdAt: string;
  completedAt: string | null;
  hasProcessedOrder: boolean;
  attempts: Attempt[];
}

export interface Stats {
  events: Record<EventStatus, number>;
  totalEvents: number;
  processedOrders: number;
  attempts: Record<string, number>;
}

async function get<T>(path: string): Promise<T> {
  const res = await fetch(`${API}${path}`, { cache: 'no-store' });
  if (!res.ok) throw new Error(`GET ${path} -> ${res.status}`);
  return res.json() as Promise<T>;
}

export const fetchEvents = (status?: string, limit = 100) =>
  get<WebhookEvent[]>(`/events?limit=${limit}${status ? `&status=${encodeURIComponent(status)}` : ''}`);

export const fetchStats = () => get<Stats>('/stats');

export async function postRetry(eventId: string): Promise<{ ok: boolean; message: string }> {
  const res = await fetch(`${API}/events/${encodeURIComponent(eventId)}/retry`, { method: 'POST', cache: 'no-store' });
  const body = await res.json().catch(() => ({}));
  return { ok: res.ok, message: res.ok ? `Retry scheduled for ${eventId}` : (body.message ?? `HTTP ${res.status}`) };
}
