// Codex's threads. Codex's app server lists them (`thread/list`), with the
// helper threads a thread spawned, and names the rollout file each one is
// kept in. Its list leaves out helper threads and its history view
// (`thread/read`) leaves out tool calls and their output, so ACP also looks
// through `~/.codex/sessions/` itself, and reads a thread from its rollout
// file, asking the app server only when the file is not there.
//
// Automatic reviewers and other threads Codex starts on its own are left out:
// they are not conversations the person had.

import path from 'node:path';
import type { RpcSession } from '../usage/probes.js';
import type { FoundChat, ParsedMessage } from './types.js';
import { chatId, inside, titleOf, isoTime, listDir, modified, parse, readHead, readLines } from './files.js';

const APP_SERVER_TIMEOUT_MS = 20_000;
const PAGE = 100;
const MAX_PAGES = 50;
const HELLO = [
  { id: 1, method: 'initialize', params: { clientInfo: { name: 'acp', title: 'ACP', version: '0.3.1' } } },
  { method: 'initialized' },
];
// The person's own threads, and the helpers they spawned.
const SOURCE_KINDS = ['cli', 'vscode', 'exec', 'appServer', 'subAgentThreadSpawn'];

async function ask(rpc: RpcSession, method: string, params: object): Promise<Record<string, any>> {
  const messages = await rpc('codex', ['app-server'], [...HELLO, { id: 2, method, params }], message => message.id === 2, APP_SERVER_TIMEOUT_MS);
  const answer = messages.find(message => message.id === 2);
  if (!answer || answer.error || !answer.result || typeof answer.result !== 'object') throw new Error(`Codex did not answer ${method}`);
  return answer.result as Record<string, any>;
}

function fromThread(thread: Record<string, any>): FoundChat {
  const parent = typeof thread.parentThreadId === 'string' && thread.parentThreadId ? thread.parentThreadId : null;
  const title = [thread.name, thread.agentNickname].find(value => typeof value === 'string' && value.trim())
    ?? titleOf(typeof thread.preview === 'string' ? thread.preview : '');
  return {
    id: chatId('codex', thread.id), agent: 'codex', sourceId: thread.id, kind: parent ? 'helper' : 'main',
    parentId: parent ? chatId('codex', parent) : null, title: title || thread.id, cwd: String(thread.cwd ?? ''),
    sourcePath: typeof thread.path === 'string' ? thread.path : '', startedAt: isoTime(thread.createdAt), updatedAt: isoTime(thread.updatedAt),
  };
}

async function listFromAppServer(rpc: RpcSession, roots: string[]): Promise<FoundChat[]> {
  const found: FoundChat[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    // From Codex's index as it stands: without useStateDbOnly Codex rescans its
    // files and repairs the index, which writes to Codex's own records (and is slow).
    const result = await ask(rpc, 'thread/list', { cwd: roots, limit: PAGE, cursor, sourceKinds: SOURCE_KINDS, useStateDbOnly: true });
    for (const thread of Array.isArray(result.data) ? result.data : []) {
      if (thread && typeof thread.id === 'string' && roots.some(root => inside(root, thread.cwd))) found.push(fromThread(thread));
    }
    cursor = typeof result.nextCursor === 'string' && result.nextCursor ? result.nextCursor : null;
    if (!cursor) break;
  }
  return found;
}

function rolloutFiles(folder: string, out: string[] = [], depth = 0): string[] {
  if (depth > 4) return out;
  for (const entry of listDir(folder)) {
    const full = path.join(folder, entry.name);
    if (entry.isDirectory()) rolloutFiles(full, out, depth + 1);
    else if (entry.isFile() && /^rollout-.*\.jsonl$/.test(entry.name)) out.push(full);
  }
  return out;
}

function threadNames(codexHome: string): Map<string, string> {
  const names = new Map<string, string>();
  for (const line of readHead(path.join(codexHome, 'session_index.jsonl'), 4 * 1024 * 1024)) {
    const entry = parse(line);
    if (entry && typeof entry.id === 'string' && typeof entry.thread_name === 'string' && entry.thread_name.trim()) names.set(entry.id, entry.thread_name);
  }
  return names;
}

/** A helper's parent, `null` for the person's own thread, or `undefined` for a thread Codex started on its own. */
function parentOf(source: unknown): string | null | undefined {
  if (typeof source === 'string') return null;
  if (!source || typeof source !== 'object') return null;
  const sub = Object.entries(source).find(([key]) => key.toLowerCase() === 'subagent')?.[1] as Record<string, any> | undefined;
  if (!sub) return undefined;
  const spawn = sub.thread_spawn;
  return spawn && typeof spawn.parent_thread_id === 'string' ? spawn.parent_thread_id : undefined;
}

// Codex adds these to the first user message; they are its setup, not the person's words.
const INJECTED = /^\s*(?:<environment_context>|<user_instructions>|<permissions instructions>|<turn_aborted>|# AGENTS\.md instructions)/;

function listFromFiles(codexHome: string, roots: string[]): FoundChat[] {
  const names = threadNames(codexHome);
  const found: FoundChat[] = [];
  for (const file of rolloutFiles(path.join(codexHome, 'sessions'))) {
    const lines = readHead(file);
    const meta = parse(lines[0] ?? '');
    const payload = meta?.type === 'session_meta' ? meta.payload : undefined;
    if (!payload || typeof payload.id !== 'string' || !roots.some(root => inside(root, payload.cwd))) continue;
    const parent = parentOf(payload.source);
    if (parent === undefined) continue;
    let firstPrompt = '';
    for (const line of lines.slice(1)) {
      const entry = parse(line);
      if (entry?.type !== 'response_item' || entry.payload?.type !== 'message' || entry.payload.role !== 'user') continue;
      firstPrompt = userTexts(entry.payload.content).join('\n');
      if (firstPrompt) break;
    }
    const nickname = (payload.source as any)?.subagent?.thread_spawn?.agent_nickname ?? (payload.source as any)?.subAgent?.thread_spawn?.agent_nickname;
    found.push({
      id: chatId('codex', payload.id), agent: 'codex', sourceId: payload.id, kind: parent ? 'helper' : 'main',
      parentId: parent ? chatId('codex', parent) : null,
      title: names.get(payload.id) || titleOf(firstPrompt) || (typeof nickname === 'string' ? nickname : '') || payload.id,
      cwd: payload.cwd, sourcePath: file, startedAt: isoTime(payload.timestamp ?? meta?.timestamp), updatedAt: modified(file),
    });
  }
  return found;
}

/**
 * The app server's list, plus what only the session files show: its list
 * leaves out the helper threads a thread spawned. Where both have a thread,
 * the app server's entry is kept.
 */
export async function discoverCodex(codexHome: string, roots: string[], rpc?: RpcSession): Promise<FoundChat[]> {
  let listed: FoundChat[] = [];
  if (rpc) {
    try { listed = await listFromAppServer(rpc, roots); } catch { /* Codex is missing or older: its files are enough. */ }
  }
  const ids = new Set(listed.map(chat => chat.id));
  return [...listed, ...listFromFiles(codexHome, roots).filter(chat => !ids.has(chat.id))];
}

function userTexts(content: unknown): string[] {
  if (!Array.isArray(content)) return typeof content === 'string' && !INJECTED.test(content) ? [content] : [];
  return content.flatMap(part => {
    if (part?.type === 'input_image' || part?.type === 'image') return ['[image]'];
    const text = typeof part?.text === 'string' ? part.text : '';
    return text.trim() && !INJECTED.test(text) ? [text] : [];
  });
}

function outputText(output: unknown): string {
  if (typeof output === 'string') return output;
  if (Array.isArray(output)) return output.map(part => typeof part?.text === 'string' ? part.text : part?.type?.includes('image') ? '[image]' : '').filter(Boolean).join('\n');
  if (output && typeof output === 'object' && 'content' in output) return outputText((output as { content: unknown }).content);
  return output === undefined ? '' : JSON.stringify(output);
}

function pretty(text: unknown): string {
  if (typeof text !== 'string') return JSON.stringify(text ?? {}, null, 2);
  try { return JSON.stringify(JSON.parse(text), null, 2); } catch { return text; }
}

/** The messages of one rollout file: the person's words, Codex's replies, tool calls and output, and messages between its agents. */
export function readCodexFile(file: string): ParsedMessage[] {
  return messagesOf(readLines(file));
}

/**
 * Whether `file` is thread `threadId`, worked on inside one of `roots`. An
 * index can name a file that now holds another thread; its first line,
 * Codex's own record of the thread, is the proof.
 */
export function isThreadFile(file: string, threadId: string, roots: string[]): boolean {
  const meta = parse(readHead(file)[0] ?? '');
  return meta?.type === 'session_meta' && meta.payload?.id === threadId && roots.some(root => inside(root, meta.payload.cwd));
}

function messagesOf(lines: string[]): ParsedMessage[] {
  const messages: ParsedMessage[] = [];
  const tools = new Map<string, string>();
  for (const line of lines) {
    const entry = parse(line);
    if (entry?.type !== 'response_item' || !entry.payload) continue;
    const item = entry.payload;
    const at = isoTime(entry.timestamp) ?? undefined;
    if (item.type === 'message' && item.role === 'user') {
      for (const text of userTexts(item.content)) messages.push({ role: 'user', kind: 'text', text: text, at });
    } else if (item.type === 'message' && item.role === 'assistant') {
      const text = outputText(item.content);
      if (text.trim()) messages.push({ role: 'assistant', kind: 'text', text: text, at });
    } else if (item.type === 'function_call' || item.type === 'custom_tool_call') {
      const tool = String(item.name ?? 'tool');
      if (typeof item.call_id === 'string') tools.set(item.call_id, tool);
      messages.push({ role: 'assistant', kind: 'tool_call', tool, text: pretty(item.type === 'function_call' ? item.arguments : item.input), at });
    } else if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') {
      const tool = typeof item.call_id === 'string' ? tools.get(item.call_id) : undefined;
      messages.push({ role: 'tool', kind: 'tool_result', ...(tool ? { tool } : {}), text: outputText(item.output), at });
    } else if (item.type === 'agent_message') {
      const text = outputText(item.content);
      if (text.trim()) messages.push({ role: 'agent', kind: 'text', text: `${item.author ?? '?'} → ${item.recipient ?? '?'}\n${text}`, at });
    }
  }
  return messages;
}

/** The same, from the app server's history, when the rollout file is gone. Tool output it does not keep is not there. */
export async function readCodexThread(rpc: RpcSession, threadId: string): Promise<ParsedMessage[]> {
  const result = await ask(rpc, 'thread/read', { threadId, includeTurns: true });
  const messages: ParsedMessage[] = [];
  for (const turn of Array.isArray(result.thread?.turns) ? result.thread.turns : []) {
    for (const item of Array.isArray(turn?.items) ? turn.items : []) {
      if (item.type === 'userMessage') for (const text of userTexts(item.content)) messages.push({ role: 'user', kind: 'text', text: text });
      else if (item.type === 'agentMessage' && typeof item.text === 'string') messages.push({ role: 'assistant', kind: 'text', text: item.text });
      else if (item.type === 'commandExecution') {
        messages.push({ role: 'assistant', kind: 'tool_call', tool: 'shell', text: String(item.command ?? '') });
        if (typeof item.aggregatedOutput === 'string') messages.push({ role: 'tool', kind: 'tool_result', tool: 'shell', text: item.aggregatedOutput });
      } else if (item.type === 'mcpToolCall') {
        const tool = `${item.server}.${item.tool}`;
        messages.push({ role: 'assistant', kind: 'tool_call', tool, text: pretty(item.arguments) });
        if (item.result !== undefined && item.result !== null) messages.push({ role: 'tool', kind: 'tool_result', tool, text: outputText(item.result) });
      }
    }
  }
  return messages;
}
