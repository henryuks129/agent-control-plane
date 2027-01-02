// Conversations brought in from the agents' own records. Read-only: ACP keeps
// its own copy and never writes to the agents' files.
//
// Types and plain functions only: the web app reads these types through
// src/app/contracts.ts, so nothing here may need Node.

export type ChatAgent = 'claude' | 'codex';

/** A conversation found in an agent's records, before or after import. */
export interface FoundChat {
  /** ACP's id for it: the same every time it is found, so it can be picked before import. */
  id: string;
  agent: ChatAgent;
  /** The agent's own id for the conversation (a helper's agent id for Claude Code helpers). */
  sourceId: string;
  /** A main conversation, or a helper chat one of them started. */
  kind: 'main' | 'helper';
  /** The main conversation's ACP id, for a helper. */
  parentId: string | null;
  title: string;
  /** The folder the agent worked in. */
  cwd: string;
  /** The agent's file the conversation is read from. */
  sourcePath: string;
  startedAt: string | null;
  updatedAt: string | null;
}

export interface ChatSummary extends FoundChat {
  imported: boolean;
  importedAt: string | null;
  /** Messages kept, once imported. */
  messages: number | null;
  /** Secrets removed on import. */
  redacted: number;
}

export type MessageRole = 'user' | 'assistant' | 'tool' | 'agent';
export type MessageKind = 'text' | 'tool_call' | 'tool_result';

export interface ChatMessage {
  n: number;
  role: MessageRole;
  kind: MessageKind;
  /** The tool's name, for a call or its result. */
  tool?: string;
  text: string;
  at?: string;
}

/** What a reader gets out of an agent's file, before redaction. */
export type ParsedMessage = Omit<ChatMessage, 'n'>;

export interface ChatDetail {
  chat: ChatSummary;
  messages: ChatMessage[];
  /** Helper chats this one started that are imported too. */
  helpers: ChatSummary[];
  /** The chat that started this helper, when that one is imported too. */
  parent: ChatSummary | null;
}

export interface ChatHit {
  chatId: string;
  title: string;
  agent: ChatAgent;
  n: number;
  role: MessageRole;
  snippet: string;
}

/** Long tool output is cut: the chat stays readable and the store stays small. */
export const MAX_MESSAGE_CHARS = 20_000;

export function cut(text: string): string {
  return text.length > MAX_MESSAGE_CHARS ? `${text.slice(0, MAX_MESSAGE_CHARS)}\n[cut: ${text.length - MAX_MESSAGE_CHARS} more characters]` : text;
}

export function titleFrom(text: string): string {
  const first = text.replace(/\s+/g, ' ').trim();
  return first.length > 80 ? `${first.slice(0, 79)}…` : first;
}
