// How acp answers when an agent asks before using a tool (ADR-0011 §3).
// Nobody is there to ask while a turn runs in the background, so the answer
// comes from the session's mode. The title is the agent's own text and can be
// wrong or hold a secret: it is neither trusted nor shown.

import fs from 'node:fs';
import path from 'node:path';
import type { RunMode } from '../../providers/registry.js';

const READING = new Set(['read', 'search']);
const CHANGING = new Set(['edit', 'delete', 'move']);

/** The path with links resolved, as far as it exists: a new file is judged by its folder. */
function real(target: string): string {
  try {
    return fs.realpathSync.native(target);
  } catch {
    const parent = path.dirname(target);
    return parent === target ? target : path.join(real(parent), path.basename(target));
  }
}

/** The path relative to the worktree, or undefined when it is outside it or inside its Git data. */
export function insideWorktree(worktree: string, target: string): string | undefined {
  const relative = path.relative(real(worktree), real(path.resolve(worktree, target)));
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return undefined;
  if (relative.split(path.sep)[0].toLowerCase() === '.git') return undefined;
  return relative;
}

/** Every path a tool call names. */
export function toolPaths(call: Record<string, any>): string[] {
  const named = [...(Array.isArray(call.locations) ? call.locations : []), ...(Array.isArray(call.content) ? call.content.filter((item: any) => item?.type === 'diff') : [])];
  return named.map((item: any) => item?.path).filter((value): value is string => typeof value === 'string');
}

/** Allowed only when the kind of tool fits the mode and every path it names is in the worktree. */
export function allowed(mode: RunMode, worktree: string, call: Record<string, any>): boolean {
  if (!READING.has(call.kind) && !(mode === 'edit' && CHANGING.has(call.kind))) return false;
  const paths = toolPaths(call);
  return paths.length > 0 && paths.every(target => insideWorktree(worktree, target) !== undefined);
}

/** The protocol's answer. Never a remembered one: "always" could reach further than this request. */
export function permissionAnswer(allow: boolean, options: unknown): object {
  const kind = allow ? 'allow_once' : 'reject_once';
  const option = Array.isArray(options) ? options.find(candidate => candidate?.kind === kind && typeof candidate.optionId === 'string') : undefined;
  return { outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } };
}
