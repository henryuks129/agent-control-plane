import { accessHeaders } from './access';
// The typed client for acp's `/api/app` endpoints. Types come from the
// server's own contract file, so the two cannot drift apart unnoticed.
import type {
  Attachment, Capabilities, FolderListing, FollowUpRequest, MessageContext, ProjectEntry,
  AgentsResponse, Changes, ConnectResponse, FullDiff, DecideRequest, MemoryResponse, NewThreadRequest, Overview, ResolvedMemory, Review,
  EditQueuedRequest, SentMessage, SlashEntry, StreamMessage, ThreadDetail, ThreadQueue, ThreadSummary,
  ChatDetail, ChatsResponse, ChatSearchResponse, ImportChatsResponse,
} from '../../src/app/contracts';

export type * from '../../src/app/contracts';

/** A reply from acp that says no. `offline` is true when acp could not be reached at all. */
export class ApiError extends Error {
  /** What kind of refusal, when acp says (no-commits, not-signed-in, …), so a page can offer the button that fixes it. */
  code?: string;
  constructor(public status: number, message: string, public offline = false, code?: string) { super(message); if (code) this.code = code; }
}

// The project the page is showing. Project routes carry it; without it the
// server uses the folder acp ui started in.
let project: string | null = localStorage.getItem('acp-project');
export const currentProject = () => project;
export function setProject(id: string | null) {
  project = id;
  if (id) localStorage.setItem('acp-project', id); else localStorage.removeItem('acp-project');
}

/** Adds ?project= to a project route. Project list, uploads and folder browsing are not per project. */
function scoped(path: string): string {
  if (!project || /^\/(projects|attachments)\b/.test(path) || (path.startsWith('/folders') && !path.includes('scope=project'))) return path;
  return `${path}${path.includes('?') ? '&' : '?'}project=${encodeURIComponent(project)}`;
}

async function call<T>(path: string, init?: { method?: string; body?: unknown }): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api/app${scoped(path)}`, {
      method: init?.method ?? 'GET',
      headers: { ...accessHeaders(), ...(init?.body !== undefined ? { 'content-type': 'application/json' } : {}) },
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
  if (!response.ok) throw new ApiError(response.status, (body as { error?: string }).error ?? response.statusText, false, (body as { code?: string }).code);
  return body as T;
}

const post = <T>(path: string, body: unknown = {}) => call<T>(path, { method: 'POST', body });
const enc = encodeURIComponent;

export const api = {
  overview: () => call<Overview>('/overview'),
  agents: (refresh = false) => call<AgentsResponse>(`/agents${refresh ? '?refresh=1' : ''}`),
  connect: (id: string, open = false) => post<ConnectResponse>(`/agents/${enc(id)}/connect`, { open }),
  install: (id: string) => post<ConnectResponse>(`/agents/${enc(id)}/install`, { open: true }),
  initMemory: () => post<MemoryResponse>('/memory/init'),
  acceptProposal: (name: string) => post<MemoryResponse>('/memory/accept', { name }),
  installGit: () => post<{ started: boolean }>('/git/install'),
  gitInit: (path?: string) => post<{ root: string }>('/projects/git-init', path ? { path } : {}),
  firstCommit: (path?: string) => post<{ root: string }>('/projects/first-commit', path ? { path } : {}),
  output: (id: string) => call<{ text: string; cut: boolean }>(`/threads/${enc(id)}/output`),
  refreshUsage: () => post<AgentsResponse>('/usage/refresh'),
  threads: () => call<{ threads: ThreadSummary[] }>('/threads'),
  thread: (id: string) => call<ThreadDetail>(`/threads/${enc(id)}`),
  start: (request: NewThreadRequest) => post<ThreadSummary>('/threads', request),
  send: (id: string, text: string, context?: MessageContext, agent?: string) => post<SentMessage>(`/threads/${enc(id)}/messages`, { text, context, agent, queue: true } satisfies FollowUpRequest),
  editQueued: (id: string, message: string, edit: EditQueuedRequest) => post<ThreadQueue>(`/threads/${enc(id)}/queue/${enc(message)}/edit`, edit),
  moveQueued: (id: string, message: string, direction: 'up' | 'down') => post<ThreadQueue>(`/threads/${enc(id)}/queue/${enc(message)}/move`, { direction }),
  removeQueued: (id: string, message: string) => post<ThreadQueue>(`/threads/${enc(id)}/queue/${enc(message)}/remove`),
  resumeQueue: (id: string) => post<ThreadQueue>(`/threads/${enc(id)}/queue/resume`),
  stop: (id: string) => post<ThreadSummary>(`/threads/${enc(id)}/stop`),
  changes: (id: string) => call<Changes>(`/threads/${enc(id)}/changes`),
  fullDiff: (id: string, revision: string) => call<FullDiff>(`/threads/${enc(id)}/diff?revision=${enc(revision)}`),
  review: (id: string) => call<Review>(`/threads/${enc(id)}/review`),
  decide: (id: string, request: DecideRequest) => post<Review>(`/threads/${enc(id)}/decision`, request),
  memory: () => call<MemoryResponse>('/memory'),
  resolve: (file: string) => call<ResolvedMemory>(`/memory/resolve?file=${enc(file)}`),
  slash: () => call<{ entries: SlashEntry[] }>('/slash'),
  capabilities: () => call<Capabilities>('/capabilities'),
  chats: () => call<ChatsResponse>('/chats'),
  chat: (id: string) => call<ChatDetail>(`/chats/${enc(id)}`),
  searchChats: (query: string) => call<ChatSearchResponse>(`/chats?q=${enc(query)}`),
  importChats: (ids: string[] | 'all') => post<ImportChatsResponse>('/chats/import', { ids }),
  projects: () => call<{ projects: ProjectEntry[] }>('/projects'),
  addProject: (path: string) => post<ProjectEntry>('/projects', { path }),
  cloneProject: (url: string, parent: string) => post<ProjectEntry>('/projects/clone', { url, parent }),
  removeProject: (id: string) => post<{ projects: ProjectEntry[] }>(`/projects/${enc(id)}/remove`),
  /** Folders on this computer, to pick a project. */
  browse: (path: string) => call<FolderListing>(`/folders?path=${enc(path)}`),
  /** Folders inside the current project, to add as context. */
  projectFolders: (path: string) => call<FolderListing>(`/folders?scope=project&path=${enc(path)}`),
  upload: async (file: File): Promise<Attachment> => {
    const data = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(',', 2)[1] ?? '');
      reader.onerror = () => reject(reader.error ?? new Error('Could not read the file'));
      reader.readAsDataURL(file);
    });
    return post<Attachment>('/attachments', { name: file.name, type: file.type || 'application/octet-stream', data });
  },
};

/**
 * Follows one thread's events. The browser reconnects on its own and sends
 * the last event's id, so nothing is shown twice or missed.
 */
export function subscribe(id: string, onMessage: (message: StreamMessage) => void, onConnection: (open: boolean) => void): () => void {
  const controller = new AbortController();
  let cursor = '';
  let retry: ReturnType<typeof setTimeout> | undefined;
  const connect = async () => {
    try {
      const response = await fetch('/api/app' + scoped('/threads/' + enc(id) + '/events'), {
        headers: {...accessHeaders(), ...(cursor ? {'Last-Event-ID':cursor} : {})}, signal:controller.signal,
      });
      if (!response.ok || !response.body) throw new Error('Stream unavailable');
      onConnection(true);
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let pending='';
      try {
        for (;;) {
          const item=await reader.read(); if(item.done) break;
          pending+=decoder.decode(item.value,{stream:true});
          let end: number;
          while((end=pending.indexOf('\n\n'))>=0) {
            const block=pending.slice(0,end); pending=pending.slice(end+2);
            const lines=block.split('\n');
            const next=lines.find(line=>line.startsWith('id: '))?.slice(4);
            const data=lines.filter(line=>line.startsWith('data: ')).map(line=>line.slice(6)).join('\n');
            if(data) { try {onMessage(JSON.parse(data) as StreamMessage);if(next)cursor=next;} catch { /* skip malformed events */ } }
          }
        }
      } finally { await reader.cancel().catch(()=>{}); }
    } catch { /* disconnected streams retry while the page is open */ }
    onConnection(false);
    if(!controller.signal.aborted) retry=setTimeout(()=>void connect(),1000);
  };
  void connect();
  return () => {controller.abort();if(retry)clearTimeout(retry);};
}
