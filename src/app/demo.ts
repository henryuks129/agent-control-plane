// Public sample data is deliberately independent of the server and local profiles.
import type { AgentInfo, AgentsResponse, Changes, DecideRequest, MemoryResponse, NewThreadRequest, Overview, ProjectEntry, Review, StreamMessage, ThreadDetail, ThreadSummary } from './contracts.js';
export type * from './contracts.js';
export class ApiError extends Error {
  constructor(public status: number, message: string, public offline = false) { super(message); }
}
const at = '2026-01-01T12:00:00.000Z';
const root = '/sample/project';
const summary: ThreadSummary = { id: 'sample-thread', name: 'Make the empty state helpful', agent: 'codex', agentName: 'Codex', model: null, mode: 'edit', status: 'done', reason: null, turns: 1, changedFiles: 1, decided: null, createdAt: at, updatedAt: at };
const thread: ThreadDetail = { ...summary, branch: 'sample/empty-state', worktree: '/sample/worktree', base: 'sample-base', turnsList: [{ n: 1, request: 'Give the empty state a clear next step. Keep the change small and show me what changed.', context: null, startedAt: at, endedAt: at, outcome: 'done', agent: 'codex', agentName: 'Codex' }], checkpoint: { turn: 1, status: 'done', goal: 'A helpful empty state', lastRequest: 'Give the empty state a clear next step.', branch: 'sample/empty-state', worktree: '/sample/worktree', changed: ['src/EmptyState.tsx'], commits: 0, lastMessage: 'The sample change is ready for review.', next: 'Review the sample change.', at }, decision: null, queue: { version: 0, messages: [], paused: null } };
const diff = 'diff --git a/src/EmptyState.tsx b/src/EmptyState.tsx\n--- a/src/EmptyState.tsx\n+++ b/src/EmptyState.tsx\n@@ -1 +1 @@\n-<p>No projects.</p>\n+<p>Choose a project to start your first thread.</p>\n';
const changes: Changes = { revision: 'sample-revision', base: 'sample-base', branch: thread.branch, files: [{ path: 'src/EmptyState.tsx', added: 1, removed: 1, binary: false, status: 'modified', previousPath: null }], added: 1, removed: 1, diff, truncated: false, available: true };
const project: ProjectEntry = { id: 'sample', name: 'Sample project', root, current: true, exists: true, threads: 1 };
const overview: Overview = { version: 'demo', project: { root, name: project.name, branch: 'main' }, otherProjects: [] };
const agent = (id: string, name: string): AgentInfo => ({ id, name, readiness: 'ready', installed: true, version: null, signedIn: true, detail: 'Sample agent · no live connection', models: null, canStartThreads: true, next: null, install: '', connectCommand: '', usage: { remainingPercent: null, windows: [] } });
const agents: AgentsResponse = { checkedAt: at, agents: [agent('codex', 'Codex'), agent('claude', 'Claude Code'), agent('opencode', 'OpenCode')] };
const memory: MemoryResponse = { layers: [{ layer: 'project', title: 'Project memory', where: '.acp/knowledge.md', inGit: true, bytes: 128, summary: 'Sample project guidance' }], knowledge: '# Sample project\n\nKeep changes small. Share compact checkpoints. Review before applying a change.', rules: [], proposals: [] };
const review: Review = { thread: summary, changes, evidence: { checks: [{ name: 'Sample check', state: 'unknown', detail: 'Illustrative result, not a check run on your project.' }], agentSays: 'This sample shows where an agent’s summary appears.', blockedBy: 'This is a demo. Open ACP on your computer to review your own work.', unscanned: [] }, decision: null, queued: 0 };
const events: StreamMessage[] = [ { type: 'event', event: { seq: 1, turn: 1, kind: 'action', text: 'Read the empty state and project guidance', at } }, { type: 'event', event: { seq: 2, turn: 1, kind: 'message', text: 'I replaced the empty message with a useful next step. Open Review to inspect the sample diff.\n\nThis is a sample conversation. No agent is running here.', at } }, { type: 'event', event: { seq: 3, turn: 1, kind: 'status', text: 'Sample complete', status: 'done', at } } ];
const read = async <T>(value: T): Promise<T> => structuredClone(value);
const blocked = async (..._args: unknown[]): Promise<never> => { throw new ApiError(403, 'This is a demo. Open ACP on your computer to use your own projects and agents.'); };
const knownThread = (id: string) => { if (id !== summary.id) throw new ApiError(404, 'This sample thread is not available.'); };
let selected: string | null = null;
export const currentProject = () => selected;
export const setProject = (id: string | null) => { selected = id; };
export const api = {
  chats: () => read({chats: []}), chat: (_id: string) => blocked(),
  searchChats: (_query: string) => read({hits: []}),
  importChats: (_ids: string[] | 'all') => blocked(),
  overview: () => read(overview), agents: (_refresh = false) => read(agents), refreshUsage: () => read(agents),
  projects: () => read({ projects: [project] }), threads: () => read({ threads: [summary] }),
  thread: async (id: string) => { knownThread(id); return read(thread); },
  changes: async (id: string) => { knownThread(id); return read(changes); },
  fullDiff: async (id: string, _revision: string) => { knownThread(id); return read({revision: changes.revision!, diff}); },
  review: async (id: string) => { knownThread(id); return read(review); },
  memory: () => read(memory), resolve: (file: string) => read({ file, sections: [{ layer: 'project' as const, title: 'Project memory', bytes: 128 }], omittedRules: [] }),
  slash: () => read({entries: []}), capabilities: () => read({commands: [], skills: [], mcp: []}),
  browse: (_path: string) => read({path: root, parent: null, entries: []}), projectFolders: (_path: string) => read({path: '.', parent: null, entries: []}),
  start: (_request: NewThreadRequest) => blocked(), send: (_id: string, _text: string, ..._rest: unknown[]) => blocked(), stop: (_id: string) => blocked(), decide: (_id: string, _request: DecideRequest) => blocked(), connect: (_id: string) => blocked(),
  editQueued: (..._args: unknown[]) => blocked(), moveQueued: (..._args: unknown[]) => blocked(), removeQueued: (..._args: unknown[]) => blocked(), resumeQueue: (_id: string) => blocked(),
  addProject: (_path: string) => blocked(), cloneProject: (_url: string, _parent: string) => blocked(), removeProject: (_id: string) => blocked(), upload: (_file: File) => blocked(),
  // The demo holds no keys and calls no model service.
  keys: () => read({ providers: [] }), saveKey: (_id: string, _request: unknown) => blocked(), testKey: (_id: string) => blocked(), removeKey: (_id: string) => blocked(), apiModels: (_refresh = false) => read({ models: [], errors: [] }),
};
export function subscribe(id: string, onMessage: (message: StreamMessage) => void, onConnection: (connected: boolean) => void): () => void {
  let closed = false;
  queueMicrotask(() => { if (!closed && id === summary.id) { onConnection(true); events.forEach(message => onMessage(structuredClone(message))); } });
  return () => { closed = true; };
}
