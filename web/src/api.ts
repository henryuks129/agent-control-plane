// The typed client for acp's `/api/app` endpoints. Types come from the
// server's own contract file, so the two cannot drift apart unnoticed.
import type {
  AgentsResponse, Changes, ConnectResponse, FullDiff, DecideRequest, MemoryResponse, NewThreadRequest, Overview, ResolvedMemory, Review,
  SlashEntry, StreamMessage, ThreadDetail, ThreadSummary,
} from '../../src/app/contracts';

export type * from '../../src/app/contracts';

/** A reply from acp that says no. `offline` is true when acp could not be reached at all. */
export class ApiError extends Error {
  constructor(public status: number, message: string, public offline = false) { super(message); }
}

async function call<T>(path: string, init?: { method?: string; body?: unknown }): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api/app${path}`, {
      method: init?.method ?? 'GET',
      headers: init?.body !== undefined ? { 'content-type': 'application/json' } : undefined,
      body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
  } catch {
    throw new ApiError(0, 'acp is not reachable', true);
  }
  // A development proxy answers 502/504 when acp's server is down.
  if (response.status === 502 || response.status === 504) throw new ApiError(response.status, 'acp is not reachable', true);
  const text = await response.text();
  let body: unknown;
  try { body = text ? JSON.parse(text) : {}; } catch { throw new ApiError(response.status, `Unexpected reply from acp (${response.status})`); }
  if (!response.ok) throw new ApiError(response.status, (body as { error?: string }).error ?? response.statusText);
  return body as T;
}

const post = <T>(path: string, body: unknown = {}) => call<T>(path, { method: 'POST', body });
const enc = encodeURIComponent;

export const api = {
  overview: () => call<Overview>('/overview'),
  agents: (refresh = false) => call<AgentsResponse>(`/agents${refresh ? '?refresh=1' : ''}`),
  connect: (id: string) => post<ConnectResponse>(`/agents/${enc(id)}/connect`),
  refreshUsage: () => post<AgentsResponse>('/usage/refresh'),
  threads: () => call<{ threads: ThreadSummary[] }>('/threads'),
  thread: (id: string) => call<ThreadDetail>(`/threads/${enc(id)}`),
  start: (request: NewThreadRequest) => post<ThreadSummary>('/threads', request),
  send: (id: string, text: string) => post<ThreadSummary>(`/threads/${enc(id)}/messages`, { text }),
  stop: (id: string) => post<ThreadSummary>(`/threads/${enc(id)}/stop`),
  changes: (id: string) => call<Changes>(`/threads/${enc(id)}/changes`),
  fullDiff: (id: string, revision: string) => call<FullDiff>(`/threads/${enc(id)}/diff?revision=${enc(revision)}`),
  review: (id: string) => call<Review>(`/threads/${enc(id)}/review`),
  decide: (id: string, request: DecideRequest) => post<Review>(`/threads/${enc(id)}/decision`, request),
  memory: () => call<MemoryResponse>('/memory'),
  resolve: (file: string) => call<ResolvedMemory>(`/memory/resolve?file=${enc(file)}`),
  slash: () => call<{ entries: SlashEntry[] }>('/slash'),
};

/**
 * Follows one thread's events. The browser reconnects on its own and sends
 * the last event's id, so nothing is shown twice or missed.
 */
export function subscribe(id: string, onMessage: (message: StreamMessage) => void, onConnection: (open: boolean) => void): () => void {
  const source = new EventSource(`/api/app/threads/${enc(id)}/events`);
  source.onopen = () => onConnection(true);
  source.onerror = () => onConnection(false);
  source.onmessage = event => {
    try { onMessage(JSON.parse(event.data) as StreamMessage); } catch { /* skip a malformed message */ }
  };
  return () => source.close();
}
