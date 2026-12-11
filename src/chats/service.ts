// Finding, importing, showing and searching the conversations the person
// already had with their agents in this repository.
//
// Read-only towards the agents: their files are opened for reading only, and
// only the conversations the person picks are read in full. Every message is
// checked for secrets, which are removed before anything is stored. The text
// is kept as data to read and search; nothing here hands it to an agent.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redactSecrets } from '../memory/agents-file.js';
import { rpcSession, type RpcSession } from '../usage/probes.js';
import { discoverClaude, readClaude } from './claude.js';
import { discoverCodex, isThreadFile, readCodexFile, readCodexThread } from './codex.js';
import { ChatStore } from './store.js';
import { cut, type ChatDetail, ChatHit, ChatMessage, ChatSummary, FoundChat, ParsedMessage } from './types.js';

export interface ChatWhere {
  /** The repository's root folder. */
  root: string;
  dataDir: string;
}

export interface ChatDeps {
  /** The person's home folder, where the agents keep their records. */
  home: string;
  /** Codex's folder; `~/.codex` unless set. */
  codexHome?: string;
  /** Talks to Codex's app server. Without it, Codex's files are read directly. */
  rpc?: RpcSession;
}

export function realChatDeps(env: NodeJS.ProcessEnv = process.env): ChatDeps {
  return { home: os.homedir(), codexHome: env.CODEX_HOME || undefined, rpc: rpcSession };
}

/** The repository's folder as given and as the system spells it: agents record either. */
function rootsOf(root: string): string[] {
  let real = root;
  try { real = fs.realpathSync.native(root); } catch { /* not there: only the given spelling */ }
  return [...new Set([root, real])];
}

function withStore<T>(dataDir: string, work: (store: ChatStore) => T): T {
  const store = new ChatStore(dataDir);
  try { return work(store); } finally { store.close(); }
}

async function discover(where: ChatWhere, deps: ChatDeps): Promise<FoundChat[]> {
  const roots = rootsOf(where.root);
  const codexHome = deps.codexHome ?? path.join(deps.home, '.codex');
  const [claude, codex] = await Promise.all([discoverClaude(deps.home, roots), discoverCodex(codexHome, roots, deps.rpc)]);
  return [...claude, ...codex];
}

/** Newest main chats first, each followed by its helpers, and theirs, at any depth. */
function ordered(chats: ChatSummary[]): ChatSummary[] {
  const newest = (a: ChatSummary, b: ChatSummary) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '');
  const oldest = (a: ChatSummary, b: ChatSummary) => (a.startedAt ?? '').localeCompare(b.startedAt ?? '');
  const ids = new Set(chats.map(chat => chat.id));
  const children = new Map<string, ChatSummary[]>();
  for (const chat of chats) if (chat.parentId && ids.has(chat.parentId)) children.set(chat.parentId, [...(children.get(chat.parentId) ?? []), chat]);
  const out: ChatSummary[] = [];
  const seen = new Set<string>();
  const visit = (chat: ChatSummary) => {
    // Each once, even if the agents' records ever made a loop.
    if (seen.has(chat.id)) return;
    seen.add(chat.id);
    out.push(chat);
    for (const child of (children.get(chat.id) ?? []).sort(oldest)) visit(child);
  };
  for (const top of chats.filter(chat => !chat.parentId || !ids.has(chat.parentId)).sort(newest)) visit(top);
  // A loop has no top; such chats still show.
  for (const chat of chats.sort(newest)) visit(chat);
  return out;
}

/** The conversations found for this repository, imported or not, and any imported ones whose source is gone. */
export async function findChats(where: ChatWhere, deps: ChatDeps): Promise<ChatSummary[]> {
  const found = await discover(where, deps);
  const imported = withStore(where.dataDir, store => store.list(where.root));
  const byId = new Map(imported.map(chat => [chat.id, chat]));
  const all: ChatSummary[] = found.map(chat => {
    const stored = byId.get(chat.id);
    byId.delete(chat.id);
    // The title shown is the stored, checked one once a chat is imported.
    return stored ? { ...chat, title: stored.title, imported: true, importedAt: stored.importedAt, messages: stored.messages, redacted: stored.redacted }
      : { ...chat, title: redactSecrets(chat.title).text, imported: false, importedAt: null, messages: null, redacted: 0 };
  });
  return ordered([...all, ...byId.values()]);
}

async function readMessages(chat: FoundChat, roots: string[], deps: ChatDeps): Promise<ParsedMessage[]> {
  if (chat.agent === 'claude') return readClaude(chat.sourcePath);
  if (chat.sourcePath && fs.existsSync(chat.sourcePath)) {
    // The file is checked, not the index that named it: only this thread, from this repository, is read.
    if (isThreadFile(chat.sourcePath, chat.sourceId, roots)) return readCodexFile(chat.sourcePath);
    throw new Error(`${chat.sourcePath} does not hold this thread in this repository; Codex's index may be out of date`);
  }
  if (!deps.rpc) throw new Error(`The file for ${chat.id} is gone, and Codex's app server is needed to read it`);
  return readCodexThread(deps.rpc, chat.sourceId);
}

export interface ImportResult {
  imported: ChatSummary[];
  /** Chats that could not be read; the others are imported all the same. */
  failed: Array<{ id: string; title: string; error: string }>;
}

/**
 * Imports the chats named by `ids` (or every one found, for `'all'`) into
 * ACP's store. Importing a chat again replaces its earlier copy.
 *
 * One chat at a time: each is read, cleaned and saved before the next is
 * read, so a large batch holds one transcript in memory and never starts
 * more than one Codex app server. A chat that cannot be read is reported
 * and the rest still go in; each chat is saved in its own transaction, so
 * what is reported as imported is exactly what is stored.
 */
export async function importChats(where: ChatWhere, ids: string[] | 'all', deps: ChatDeps, now: () => Date = () => new Date()): Promise<ImportResult> {
  // Read before discovery, which can wait on Codex's app server: chats dropped at any point after this are not brought back.
  const generation = withStore(where.dataDir, store => store.generation(where.root));
  const found = await discover(where, deps);
  const byId = new Map(found.map(chat => [chat.id, chat]));
  const picked = ids === 'all' ? found : ids.map(id => {
    const chat = byId.get(id);
    if (!chat) throw new Error(`No chat called ${id} for this repository. Run acp chats to see the ones found`);
    return chat;
  });
  const result: ImportResult = { imported: [], failed: [] };
  const store = new ChatStore(where.dataDir);
  try {
    for (const chat of picked) {
      let redacted = 0;
      const clean = (text: string) => { const cleaned = redactSecrets(text); redacted += cleaned.count; return cleaned.text; };
      const title = clean(chat.title);
      try {
        const parsed = await readMessages(chat, rootsOf(where.root), deps);
        // Secrets are removed from the whole text first; only then is it cut, so a cut cannot leave part of one.
        const messages: ChatMessage[] = parsed.map((message, index) => ({ ...message, n: index + 1, text: cut(clean(message.text)) }));
        result.imported.push(store.save(where.root, { ...chat, title }, messages, redacted, now().toISOString(), generation));
      } catch (error) {
        result.failed.push({ id: chat.id, title, error: error instanceof Error ? error.message : String(error) });
      }
      // Lets the server answer other requests between chats.
      await new Promise(resolve => setImmediate(resolve));
    }
  } finally {
    store.close();
  }
  return result;
}

export function showChat(where: ChatWhere, id: string): ChatDetail | undefined {
  return withStore(where.dataDir, store => {
    const chat = store.get(where.root, id);
    if (!chat) return undefined;
    return { chat, messages: store.messages(where.root, id), helpers: store.list(where.root).filter(other => other.parentId === id), parent: chat.parentId ? store.get(where.root, chat.parentId) ?? null : null };
  });
}

export function searchChats(where: ChatWhere, query: string): ChatHit[] {
  const text = query.trim();
  if (!text) return [];
  return withStore(where.dataDir, store => store.search(where.root, text));
}

/**
 * Drops ACP's copies of the chats imported for this repository. Imported
 * chats are filed by folder, so they would otherwise pass to whatever
 * repository is later added at the same folder. The agents' own records are
 * not touched, so the chats can be imported again.
 */
export function forgetChats(where: ChatWhere): void {
  withStore(where.dataDir, store => store.forget(where.root));
}
