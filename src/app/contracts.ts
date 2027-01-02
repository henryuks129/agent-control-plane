// The one wire contract between acp's server and its web app.
//
// Both sides import these types: the server builds them in `src/app/api.ts`
// from core types (sessions, agents, usage, memory, skills) through small
// adapters, and the client in `web/` reads them. Nothing here is stored; a
// stored format stays with the module that owns it.
//
// Every field that can be unknown says so (`null` or a `known: false`
// shape), so the app shows "not known" instead of a guess.

export const API_PREFIX = '/api/app';

export interface ApiError { error: string }

// ---- Project ----

export interface ProjectInfo {
  /** The folder `acp ui` serves, or null when it is not inside a Git repository. */
  root: string | null;
  name: string;
  /** The checked-out branch, or null when detached or not a repository. */
  branch: string | null;
  /** Why the project cannot be used, for example "not a Git repository". */
  problem?: string;
}

export interface Overview {
  version: string;
  project: ProjectInfo;
  /** Other projects that have threads on this computer. They open from their own `acp ui`. */
  otherProjects: Array<{ root: string; name: string; threads: number }>;
}

/** A project on the sidebar's list. `current` is the folder `acp ui` started in. */
export interface ProjectEntry {
  id: string;
  name: string;
  root: string;
  current: boolean;
  /** False when the folder has gone since it was added. */
  exists: boolean;
  threads: number;
}

export interface AddProjectRequest { path: string }
export interface CloneProjectRequest { url: string; parent: string }

export interface FolderListing {
  /** Absolute for picking a project; relative to the project for picking context. */
  path: string;
  parent: string | null;
  entries: Array<{ name: string; path: string; isGit: boolean }>;
}

// ---- Agents and usage ----

export type AgentReadiness = 'ready' | 'signed-out' | 'not-installed' | 'unchecked';

export interface UsageWindow {
  /** `5h`, `week`, `day`, or minutes. */
  window: string;
  usedPercent: number;
  resetsAt: string | null;
  /** Where the number came from, in words a person can check. */
  from: string;
  checkedAt: string;
  plan: string | null;
}

export interface AgentInfo {
  id: string;
  name: string;
  readiness: AgentReadiness;
  installed: boolean;
  version: string | null;
  /** null: the tool has no command that reports its sign-in. */
  signedIn: boolean | null;
  /** Safe to show: a plan or provider name, never an email or key. */
  detail: string;
  /** null: the tool cannot list its models. */
  models: Array<{ id: string; free: boolean }> | null;
  /** True when threads can run on this agent from the app today. */
  canStartThreads: boolean;
  /** What the person should do next, as text, when something is missing. */
  next: string | null;
  install: string;
  /** The terminal command that opens this tool's own sign-in. Never run by the app. */
  connectCommand: string;
  usage: {
    /** null when the agent has reported nothing. */
    remainingPercent: number | null;
    windows: UsageWindow[];
  };
}

export interface AgentsResponse {
  checkedAt: string;
  agents: AgentInfo[];
}

export interface ConnectResponse {
  /** Signing in opens a browser and belongs to the person, so the app hands back the command. */
  command: string;
  steps: string | null;
}

// ---- Threads ----

export type ThreadStatus = 'working' | 'needs-you' | 'done' | 'stopped';
export type ThreadMode = 'ask' | 'edit';

export interface ThreadSummary {
  id: string;
  name: string;
  agent: string;
  agentName: string;
  model: string | null;
  mode: ThreadMode;
  status: ThreadStatus;
  reason: string | null;
  turns: number;
  /** Files changed in the thread's worktree, from its last checkpoint. */
  changedFiles: number;
  /** The person's verdict on its change, or null while undecided. */
  decided: 'approved' | 'rejected' | null;
  createdAt: string;
  updatedAt: string;
}

export interface ThreadCheckpoint {
  turn: number;
  status: ThreadStatus;
  goal: string;
  lastRequest: string;
  branch: string;
  worktree: string;
  changed: string[];
  commits: number;
  lastMessage: string;
  next: string;
  at: string;
}

export interface ThreadTurn {
  n: number;
  /** The person's own words. */
  request: string;
  /** What the person added to this message with +, or null. */
  context: TurnContext | null;
  startedAt: string;
  endedAt: string | null;
  outcome: ThreadStatus | null;
  /** The agent that ran this turn, or null when it was not recorded. */
  agent: string | null;
  agentName: string | null;
}

export interface ThreadDetail extends ThreadSummary {
  branch: string;
  worktree: string;
  base: string;
  turnsList: ThreadTurn[];
  checkpoint: ThreadCheckpoint | null;
  decision: ReviewDecision | null;
  queue: ThreadQueue;
}

// ---- The queue: messages waiting for the agent to finish ----

export interface QueuedMessage {
  id: string;
  /** Goes up with every edit. An edit names the one it changes, so two pages cannot overwrite each other unseen. */
  revision: number;
  /** The person's own words. */
  text: string;
  context: TurnContext | null;
  agent: string;
  agentName: string;
  addedAt: string;
}

/**
 * Why nothing in the queue starts until the person resumes it. `failed`: the
 * last turn needs them; `stopped`: they stopped it; `restarted`: it was
 * queued before acp's server or the computer last started; `not-started`: the
 * next message could not be started.
 */
export interface QueuePause {
  why: 'failed' | 'stopped' | 'restarted' | 'not-started';
  detail: string | null;
}

export interface ThreadQueue {
  /** Goes up with every change, so a page can tell which of two answers is newer. */
  version: number;
  /** In the order they will start. */
  messages: QueuedMessage[];
  paused: QueuePause | null;
}

/** The thread after a message, and whether that message waits in the queue or started. */
export interface SentMessage extends ThreadSummary {
  queued: boolean;
  queue: ThreadQueue;
}

export interface EditQueuedRequest { text: string; revision: number }
export interface MoveQueuedRequest { direction: 'up' | 'down' }

/** What the composer's + adds to one message. Every name is checked before the agent starts. */
export interface MessageContext {
  /** Ids from `POST /attachments`. */
  attachments?: string[];
  /** Folders inside the project, relative to its root. */
  folders?: string[];
  skills?: string[];
  mcp?: string[];
}

export interface TurnContext {
  attachments: Array<{ id: string; name: string; type: string; size: number }>;
  folders: string[];
  skills: string[];
  mcp: string[];
}

export interface NewThreadRequest {
  agent: string;
  request: string;
  mode?: ThreadMode;
  model?: string;
  name?: string;
  context?: MessageContext;
}

export interface StopRequest {
  /**
   * The turn the person saw running. Refused when another turn is running
   * now, so a request resent after the browser renews its session cannot
   * stop a turn nobody asked to stop.
   */
  turn: number;
}

export interface FollowUpRequest {
  text: string;
  context?: MessageContext;
  /** Moves the thread to this agent. It starts its own conversation, given the earlier requests; the worktree keeps the work so far. */
  agent?: string;
  /** The model from this turn on. With the same agent the conversation carries on; with `agent`, it is that agent's model. */
  model?: string;
  /** Wait in the thread's queue when the agent is working. Without it, a busy thread refuses the message. */
  queue?: boolean;
}

/** A file uploaded for a message. Kept in acp's data folder until a message uses it. */
export interface Attachment {
  id: string;
  name: string;
  type: string;
  size: number;
}

export interface AttachmentUpload {
  name: string;
  type: string;
  /** The file, base64. */
  data: string;
}

/** Everything + can add: acp's words, skills a task can get, MCP servers `acp import` brought in. */
export interface Capabilities {
  commands: SlashEntry[];
  skills: Array<{ name: string; summary: string; source: string }>;
  mcp: Array<{ name: string; from: string; transport: 'stdio' | 'http' }>;
}

// ---- Run events, streamed live ----

/**
 * One thing that happened in a thread, in order. `seq` is the event's place in
 * the thread's event log: the stream resumes from the last `seq` it saw.
 */
export type RunEventKind = 'request' | 'message' | 'action' | 'error' | 'status';

export interface RunEvent {
  seq: number;
  turn: number;
  kind: RunEventKind;
  text: string;
  at: string;
  /** For `status`: how the turn ended. */
  status?: ThreadStatus;
}

/** Server-sent event names on `GET /api/app/threads/:id/events`. */
export type StreamMessage =
  | { type: 'event'; event: RunEvent }
  | { type: 'thread'; thread: ThreadSummary; queue: ThreadQueue };

// ---- Changes and review ----

export interface ChangedFile {
  path: string;
  added: number;
  removed: number;
  /** A file Git sees as binary has no line counts. */
  binary: boolean;
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  /** For a rename: the name it had. */
  previousPath: string | null;
}

/** The whole readable diff of one revision, for when `Changes.diff` was cut. */
export interface FullDiff {
  revision: string;
  diff: string;
}

export interface Changes {
  /** A hash of exactly this diff. Approval names it, so a later change cannot ride on an older approval. */
  revision: string | null;
  base: string;
  branch: string;
  files: ChangedFile[];
  added: number;
  removed: number;
  /** The unified diff. Cut at `DIFF_LIMIT_BYTES`; `truncated` then says so, and `/diff` has the rest. */
  diff: string;
  truncated: boolean;
  /** False when the worktree is gone, so nothing can be read. */
  available: boolean;
}

export type EvidenceState = 'passed' | 'failed' | 'not-run' | 'unknown';

export interface Evidence {
  /** Facts read from Git and the session record. */
  checks: Array<{ name: string; state: EvidenceState; detail: string }>;
  /** The agent's own last words: model judgment, never a check. */
  agentSays: string | null;
  /** Why approval is off, or null when it can be approved. */
  blockedBy: string | null;
  /** Every changed file the secret scan could not read as text, each named where the person approves. */
  unscanned: string[];
}

export interface Review {
  thread: ThreadSummary;
  changes: Changes;
  evidence: Evidence;
  decision: ReviewDecision | null;
  /** Messages waiting in the thread's queue. Deciding closes the thread, so they are never sent. */
  queued: number;
}

export interface ReviewDecision {
  verdict: 'approved' | 'rejected';
  revision: string;
  note: string | null;
  at: string;
  /** For an approval: the files written to the project. */
  applied: string[];
}

export interface DecideRequest {
  verdict: 'approved' | 'rejected';
  /** The revision the person reviewed. Refused when the changes have moved on. */
  revision: string;
  note?: string;
}

// ---- Memory ----

export interface MemoryLayer {
  layer: 'user' | 'project' | 'rule' | 'task';
  title: string;
  where: string;
  inGit: boolean;
  /** Bytes, or null when the layer has no file yet. */
  bytes: number | null;
  /** A short count people read: "6 lines", "2 rules". */
  summary: string;
}

export interface MemoryRule {
  name: string;
  paths: string[];
  keywords: string[];
  check: string | null;
  learnedFrom: string | null;
  body: string;
}

export interface MemoryResponse {
  layers: MemoryLayer[];
  knowledge: string;
  rules: MemoryRule[];
  proposals: Array<{ name: string; paths: string[]; body: string }>;
}

export interface ResolvedMemory {
  file: string;
  sections: Array<{ layer: MemoryLayer['layer']; title: string; bytes: number }>;
  omittedRules: string[];
}

// ---- The `/` menu ----

export interface SlashEntry {
  label: string;
  about: string;
  kind: 'command' | 'skill';
  source: string | null;
}

// ---- API keys and their models (Settings) ----
//
// A key never comes back from the server: only where it is kept and, for a
// long key, its last four characters.

export interface KeyInfo {
  /** The service, as `acp keys add <id>` takes it. */
  id: string;
  name: string;
  local: boolean;
  keyRequired: boolean;
  /** Where the key was found, or null when none is saved. */
  source: 'keychain' | '.env' | 'environment' | null;
  masked: string;
  extra: Array<{ env: string; label: string; set: boolean }>;
  capabilities: { chat: boolean; tools: boolean; vision: boolean; streaming: boolean };
  docs: string[];
  /** Routes acp uses that the service's docs do not show. */
  notInDocs: string[];
  /** Models in the cached list, and when it was fetched; null when never. */
  models: number | null;
  checkedAt: string | null;
}

export interface KeysResponse {
  providers: KeyInfo[];
}

export interface SaveKeyRequest {
  /** Empty for a local server that needs none. */
  key?: string;
  /** Extra settings by variable name, such as CLOUDFLARE_ACCOUNT_ID. */
  extra?: Record<string, string>;
}

export interface KeyTestResponse {
  provider: KeyInfo;
  ok: boolean;
  /** The models found, when the test passed. */
  models: string[];
  /** Why it failed, with any key removed. */
  error: string | null;
  /** Set when the key was saved but the service has no free way to check it. */
  note: string | null;
}

export interface ApiModel {
  provider: string;
  /** The model as its service names it. */
  id: string;
  /** `<service>/<model>`: what `acp run api --model` and routing take. */
  name: string;
  /** What an OpenCode thread takes: `acp-<service>/<model>`. */
  opencode: string;
}

export interface ApiModelsResponse {
  models: ApiModel[];
  /** Services whose list could not be fetched, and why (redacted). */
  errors: Array<{ provider: string; error: string }>;
}

// ---- Chats imported from the agents (src/chats/) ----

export type { ChatAgent, ChatSummary, ChatMessage, ChatDetail, ChatHit, MessageRole, MessageKind } from '../chats/types.js';

export interface ChatsResponse { chats: import('../chats/types.js').ChatSummary[] }
export interface ChatSearchResponse { hits: import('../chats/types.js').ChatHit[] }
/** `ids` are chat ids from the list, or `'all'`. */
export interface ImportChatsRequest { ids: string[] | 'all' }
export interface ImportChatsResponse {
  imported: import('../chats/types.js').ChatSummary[];
  /** Chats that could not be read; the others were imported. */
  failed: Array<{ id: string; title: string; error: string }>;
}
