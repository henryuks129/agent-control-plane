// What happens when an agent asks before using a tool (ADR-0011 §3). The
// request is first reduced to what it would really do, then put to one
// decision function. The default one answers from the thread's mode, since
// nobody is there to ask while a turn runs in the background; another, such
// as asking the person, takes its place without changing anything else.
//
// The title is the agent's own text and can be wrong or hold a secret: it is
// neither trusted nor shown.

import fs from 'node:fs';
import path from 'node:path';
import type { RunMode } from '../../providers/registry.js';
import { commandProgram } from '../agents.js';

export interface ApprovalRequest {
  mode: RunMode;
  /** The thread's worktree. */
  worktree: string;
  /** What the call would do, whatever it calls itself. */
  action: 'read' | 'change' | 'command' | 'other';
  /** Every path it names, as the agent wrote them. */
  paths: string[];
  /** The program a command starts, without its arguments. */
  program?: string;
}

export interface Decision {
  allow: boolean;
  /** Why not, to finish the sentence "It was not done, because …". */
  reason?: string;
}

export type Decide = (request: ApprovalRequest) => Decision | Promise<Decision>;

const READING = new Set(['read', 'search']);
const CHANGING = new Set(['edit', 'delete', 'move']);

/** The names agents give a path in a tool's arguments. */
const PATH_ARGUMENT = /^(?:(?:file|abs|absolute|old|new|source|destination|notebook)_?path|path|filename|destination|directory|directories|parent_?dir)$/i;

/** Folders and files that decide what a tool runs by itself later: hooks, and agents' own settings. */
const RUNS_THINGS = new Set([
  '.husky', '.githooks', '.claude', '.codex', '.opencode', '.gemini', '.qwen', '.kilo', '.kilocode', '.kimi', '.vibe', '.cline', '.goose', '.grok', '.copilot',
  'opencode.json', 'opencode.jsonc', 'kilo.json', 'kilo.jsonc', '.mcp.json', '.envrc', '.gitconfig', '.gitmodules', '.pre-commit-config.yaml', 'lefthook.yml',
]);

const MAX_LINKS = 40;

/**
 * The path with links resolved, as far as it exists: a new file is judged by
 * its folder. A link to something that is not there yet is followed too,
 * since writing through it creates what it names.
 */
function real(target: string, links = 0): string {
  try {
    return fs.realpathSync.native(target);
  } catch {
    const parent = path.dirname(target);
    if (parent === target) return target;
    const folder = real(parent, links);
    let link: string | undefined;
    try { link = fs.readlinkSync(path.join(folder, path.basename(target))); } catch { /* not a link */ }
    if (link === undefined) return path.join(folder, path.basename(target));
    if (links >= MAX_LINKS) throw new Error('too many links');
    return real(path.resolve(folder, link), links + 1);
  }
}

/** The path as the system would open it: each `..` leaves the folder a link led to, not the one the link is in. */
function asOpened(worktree: string, target: string): string {
  const full = path.isAbsolute(target) ? target : `${worktree}${path.sep}${target}`;
  let at = path.parse(full).root;
  for (const part of full.slice(at.length).split(path.sep === '\\' ? /[\\/]/ : '/')) {
    if (part === '..') at = path.dirname(real(at));
    else if (part && part !== '.') at = path.join(at, part);
  }
  return at;
}

/**
 * The real path relative to the worktree, or undefined when it is outside. A
 * `..` after a link leads elsewhere when the path is tidied first, and acp
 * cannot tell which the agent does, so both must be inside.
 */
function within(worktree: string, target: string): string[] | undefined {
  // The agent, or a shell it uses, could read these as somewhere else.
  if (target.startsWith('~') || /^[a-z][a-z\d+.-]+:/i.test(target)) return undefined;
  let readings: string[];
  try {
    const root = real(worktree);
    readings = [path.resolve(worktree, target), asOpened(worktree, target)].map(reading => path.relative(root, real(reading)));
  } catch { return undefined; }
  return readings.some(relative => relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) ? undefined : readings;
}

const parts = (relative: string) => relative.toLowerCase().split(/[\\/]/);

/** The path relative to the worktree, or undefined when it is outside it or inside Git's data. */
export function insideWorktree(worktree: string, target: string): string | undefined {
  const readings = within(worktree, target);
  return readings === undefined || readings.some(relative => parts(relative).includes('.git')) ? undefined : readings[0];
}

function pathArguments(value: unknown, named = false, depth = 0): string[] {
  if (typeof value === 'string') return named ? [value] : [];
  if (typeof value !== 'object' || value === null || depth > 4) return [];
  if (Array.isArray(value)) return value.flatMap(item => pathArguments(item, named, depth + 1));
  return Object.entries(value).flatMap(([name, item]) => pathArguments(item, PATH_ARGUMENT.test(name), depth + 1));
}

const diffs = (call: Record<string, any>): any[] => (Array.isArray(call.content) ? call.content.filter((item: any) => item?.type === 'diff') : []);

/** Every path a tool call names: where it says it works, in its changes, and in its arguments. */
export function toolPaths(call: Record<string, any>): string[] {
  const named = [...(Array.isArray(call.locations) ? call.locations : []), ...diffs(call)].map((item: any) => item?.path).filter((value): value is string => typeof value === 'string');
  return [...new Set([...named, ...pathArguments(call.rawInput)])];
}

/** The program a call would run, when it carries a command. */
export function toolProgram(call: Record<string, any>): string | undefined {
  const command = call.rawInput?.command ?? call.rawInput?.cmd;
  if (typeof command === 'string') return commandProgram(command);
  if (Array.isArray(command)) return commandProgram(command.map(String).join(' '));
  return undefined;
}

export function approvalRequest(mode: RunMode, worktree: string, call: Record<string, any>): ApprovalRequest {
  const program = toolProgram(call);
  const action = program !== undefined || call.kind === 'execute' ? 'command'
    : CHANGING.has(call.kind) || (READING.has(call.kind) && diffs(call).length > 0) ? 'change'
    : READING.has(call.kind) ? 'read' : 'other';
  return { mode, worktree, action, paths: toolPaths(call), ...(program === undefined ? {} : { program }) };
}

/** Allows reading, and in an edit thread changing files, inside the worktree. Refuses everything else. */
export function decideByMode({ mode, worktree, action, paths }: ApprovalRequest): Decision {
  const no = (reason: string): Decision => ({ allow: false, reason });
  if (action === 'command') return no('acp does not approve commands during a turn');
  if (action === 'other') return no('acp does not know what it would do');
  if (action === 'change' && mode === 'ask') return no('this thread is read-only');
  if (paths.length === 0) return no('it did not say which file');
  for (const target of paths) {
    const readings = within(worktree, target);
    if (readings === undefined) return no('it reaches outside this thread\'s worktree');
    // The name as given counts as well: a hook folder can itself be a link.
    const given = path.relative(worktree, path.resolve(worktree, target));
    const names = [...readings.flatMap(parts), ...(given.startsWith('..') ? [] : parts(given))];
    if (names.includes('.git')) return no('it is part of Git\'s own data');
    if (action === 'change' && names.some(name => RUNS_THINGS.has(name))) return no('it can decide what runs on this computer. Change it yourself if you want it');
    if (action === 'read' && names.some(name => /^\.env(?:\.|$)/.test(name) && !name.endsWith('.example'))) return no('it may hold secrets');
  }
  return { allow: true };
}

/** The agent's choice for this one request. Never a remembered one: "always" could reach further than it. */
export function onceOption(allow: boolean, options: unknown): string | undefined {
  const kind = allow ? 'allow_once' : 'reject_once';
  return Array.isArray(options) ? options.find(candidate => candidate?.kind === kind && typeof candidate.optionId === 'string')?.optionId : undefined;
}

export const permissionAnswer = (optionId: string | undefined): object => ({ outcome: optionId === undefined ? { outcome: 'cancelled' } : { outcome: 'selected', optionId } });
