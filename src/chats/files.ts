// Reading the agents' files without changing them: every open is read-only,
// and discovery reads only the start of a file.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { redactSecrets } from '../memory/agents-file.js';
import { titleFrom, type ChatAgent } from './types.js';

/** A title from the first words of `text`, with secrets removed before it is shortened, so a cut can never leave part of one. */
export const titleOf = (text: string) => titleFrom(redactSecrets(text).text);

/** ACP's id for a chat: the same each time it is found, so it can be picked before it is imported. */
export function chatId(agent: ChatAgent, sourceId: string): string {
  return `${agent}-${createHash('sha256').update(`${agent}\0${sourceId}`).digest('hex').slice(0, 10)}`;
}

/** The first `bytes` of a file, cut back to whole lines. Empty when it cannot be read. */
export function readHead(file: string, bytes = 256 * 1024): string[] {
  let handle: number | undefined;
  try {
    handle = fs.openSync(file, 'r');
    const buffer = Buffer.alloc(bytes);
    const read = fs.readSync(handle, buffer, 0, bytes, 0);
    const text = buffer.subarray(0, read).toString('utf8');
    const lines = text.split('\n');
    // The last line may be cut off unless the whole file fit.
    if (read === bytes) lines.pop();
    return lines;
  } catch {
    return [];
  } finally {
    if (handle !== undefined) fs.closeSync(handle);
  }
}

export function readLines(file: string): string[] {
  return fs.readFileSync(file, 'utf8').split('\n');
}

export function parse(line: string): Record<string, any> | undefined {
  if (!line.trim()) return undefined;
  try {
    const value = JSON.parse(line);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Whether `folder` is `root` or inside it. */
export function inside(root: string, folder: unknown): boolean {
  if (typeof folder !== 'string' || !folder) return false;
  const relative = path.relative(root, folder);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

export function isoTime(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value < 1e12 ? value * 1000 : value).toISOString();
  if (typeof value === 'string' && !Number.isNaN(Date.parse(value))) return new Date(value).toISOString();
  return null;
}

export function modified(file: string): string | null {
  try { return fs.statSync(file).mtime.toISOString(); } catch { return null; }
}

export function listDir(folder: string): fs.Dirent[] {
  try { return fs.readdirSync(folder, { withFileTypes: true }); } catch { return []; }
}
