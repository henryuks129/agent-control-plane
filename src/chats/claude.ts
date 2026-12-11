// Claude Code's transcripts: `~/.claude/projects/<folder>/<session>.jsonl`,
// one JSON entry per line, and each session's helper chats in
// `<session>/subagents/agent-<id>.jsonl`. The folder name is the working
// directory with every other character turned into `-`, which is ambiguous,
// so a folder is only a candidate; the `cwd` written in its entries decides.

import path from 'node:path';
import type { FoundChat, ParsedMessage } from './types.js';
import { chatId, inside, titleOf, isoTime, listDir, modified, parse, readHead, readLines } from './files.js';

const encode = (folder: string) => folder.replace(/[^A-Za-z0-9]/g, '-');

interface Head { cwd?: string; title?: string; firstPrompt?: string; startedAt: string | null }

function readHeadInfo(file: string): Head {
  const head: Head = { startedAt: null };
  for (const line of readHead(file)) {
    const entry = parse(line);
    if (!entry) continue;
    if (entry.type === 'custom-title' && typeof entry.customTitle === 'string') head.title = entry.customTitle;
    if (!head.cwd && typeof entry.cwd === 'string') head.cwd = entry.cwd;
    if (!head.startedAt) head.startedAt = isoTime(entry.timestamp);
    if (!head.firstPrompt && entry.type === 'user' && !entry.isMeta) {
      const text = textOf(entry.message?.content);
      if (text) head.firstPrompt = text;
    }
  }
  return head;
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n');
}

export function discoverClaude(home: string, roots: string[]): FoundChat[] {
  const projects = path.join(home, '.claude', 'projects');
  const prefixes = [...new Set(roots.map(encode))];
  const found: FoundChat[] = [];
  for (const folder of listDir(projects)) {
    if (!folder.isDirectory() || !prefixes.some(prefix => folder.name === prefix || folder.name.startsWith(`${prefix}-`))) continue;
    const dir = path.join(projects, folder.name);
    for (const file of listDir(dir)) {
      if (!file.isFile() || !file.name.endsWith('.jsonl')) continue;
      const sourceId = file.name.slice(0, -'.jsonl'.length);
      const sourcePath = path.join(dir, file.name);
      const head = readHeadInfo(sourcePath);
      if (!roots.some(root => inside(root, head.cwd))) continue;
      const id = chatId('claude', sourceId);
      found.push({
        id, agent: 'claude', sourceId, kind: 'main', parentId: null,
        title: head.title || titleOf(head.firstPrompt ?? '') || sourceId,
        cwd: head.cwd!, sourcePath, startedAt: head.startedAt, updatedAt: modified(sourcePath),
      });
      const helpers = path.join(dir, sourceId, 'subagents');
      for (const helper of listDir(helpers)) {
        const match = /^agent-(.+)\.jsonl$/.exec(helper.name);
        if (!helper.isFile() || !match) continue;
        const helperPath = path.join(helpers, helper.name);
        const info = readHeadInfo(helperPath);
        // Where a helper records its own folder, that folder decides, as for any chat; one that records none worked in its parent's.
        if (info.cwd && !roots.some(root => inside(root, info.cwd))) continue;
        found.push({
          id: chatId('claude', match[1]), agent: 'claude', sourceId: match[1], kind: 'helper', parentId: id,
          title: info.title || titleOf(info.firstPrompt ?? '') || `Helper ${match[1]}`,
          cwd: info.cwd ?? head.cwd!, sourcePath: helperPath, startedAt: info.startedAt, updatedAt: modified(helperPath),
        });
      }
    }
  }
  return found;
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map(block => block?.type === 'text' ? String(block.text ?? '') : block?.type === 'image' ? '[image]' : '').filter(Boolean).join('\n');
}

/**
 * The messages of one transcript. Kept: what the person wrote, the agent's
 * replies, its tool calls and their results. Left out: the agent's private
 * reasoning, entries the tool added itself (`isMeta`), and bookkeeping lines.
 */
export function readClaude(file: string): ParsedMessage[] {
  const messages: ParsedMessage[] = [];
  const tools = new Map<string, string>();
  for (const line of readLines(file)) {
    const entry = parse(line);
    if (!entry || (entry.type !== 'user' && entry.type !== 'assistant') || entry.isMeta || entry.isCompactSummary) continue;
    const at = isoTime(entry.timestamp) ?? undefined;
    const content = entry.message?.content;
    const role = entry.type === 'assistant' ? 'assistant' : 'user';
    if (typeof content === 'string') {
      if (content.trim()) messages.push({ role, kind: 'text', text: content, at });
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) messages.push({ role, kind: 'text', text: block.text, at });
      else if (block?.type === 'image') messages.push({ role, kind: 'text', text: '[image]', at });
      else if (block?.type === 'tool_use') {
        const tool = String(block.name ?? 'tool');
        if (typeof block.id === 'string') tools.set(block.id, tool);
        messages.push({ role: 'assistant', kind: 'tool_call', tool, text: JSON.stringify(block.input ?? {}, null, 2), at });
      } else if (block?.type === 'tool_result') {
        const tool = typeof block.tool_use_id === 'string' ? tools.get(block.tool_use_id) : undefined;
        messages.push({ role: 'tool', kind: 'tool_result', ...(tool ? { tool } : {}), text: resultText(block.content), at });
      }
    }
  }
  return messages;
}
