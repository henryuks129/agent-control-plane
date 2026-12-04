// What a thread changed, read from Git, and how an approved change reaches
// the project.
//
// A thread works in its own worktree. Its change is everything that differs
// from the commit it started from: its commits, edits not yet committed and
// new files. That is read through a temporary copy of the worktree's index,
// so looking never stages anything in the agent's worktree.
//
// Every view of one change (the file list, the diff on screen, the patch
// approval applies and its revision) is read from one snapshot of that
// index, so what the person reviews is what the revision names. The patch
// stays bytes from Git to the project: decoding it as text would turn a
// non-UTF-8 byte into a different one.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ChangedFile, Changes } from './contracts.js';

const exec = promisify(execFile);
const MAX_BUFFER = 64 * 1024 * 1024;

/** The diff the page receives is cut here; the full diff is one request away, for the same revision. */
export const DIFF_LIMIT_BYTES = 400_000;

async function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  return (await exec('git', args, { cwd, maxBuffer: MAX_BUFFER, env: env ? { ...process.env, ...env } : undefined })).stdout;
}

async function gitBytes(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<Buffer> {
  return (await exec('git', args, { cwd, maxBuffer: MAX_BUFFER, encoding: 'buffer', env: env ? { ...process.env, ...env } : undefined })).stdout;
}

const STATUS: Record<string, ChangedFile['status']> = { A: 'added', M: 'modified', D: 'deleted', R: 'renamed', C: 'added', T: 'modified' };

/** `--name-status -z`: a status, then one path, or two for a rename or copy. */
function parseNameStatus(text: string): Map<string, { status: ChangedFile['status']; from: string | null }> {
  const out = new Map<string, { status: ChangedFile['status']; from: string | null }>();
  const fields = text.split('\0');
  for (let i = 0; i < fields.length && fields[i];) {
    const code = fields[i++];
    if (code[0] === 'R' || code[0] === 'C') {
      const from = fields[i++];
      out.set(fields[i++], { status: STATUS[code[0]], from: code[0] === 'R' ? from : null });
    } else {
      out.set(fields[i++], { status: STATUS[code[0]] ?? 'modified', from: null });
    }
  }
  return out;
}

/** `--numstat -z`: "added<TAB>removed<TAB>path", or an empty path followed by the old and new names of a rename. */
function parseNumstat(text: string): Array<{ path: string; added: number; removed: number; binary: boolean }> {
  const out: Array<{ path: string; added: number; removed: number; binary: boolean }> = [];
  const fields = text.split('\0');
  for (let i = 0; i < fields.length && fields[i];) {
    const [added, removed, ...rest] = fields[i++].split('\t');
    let file = rest.join('\t');
    if (!file) { i++; file = fields[i++]; }
    const binary = added === '-';
    out.push({ path: file, added: binary ? 0 : Number(added), removed: binary ? 0 : Number(removed), binary });
  }
  return out;
}

/** `--raw -z`: the paths whose old or new mode is a submodule pointer (160000). */
function parseGitlinks(text: string): string[] {
  const links: string[] = [];
  const fields = text.split('\0');
  for (let i = 0; i < fields.length && fields[i];) {
    const [srcMode, dstMode, , , status] = fields[i++].slice(1).split(' ');
    const paths = status[0] === 'R' || status[0] === 'C' ? [fields[i++], fields[i++]] : [fields[i++]];
    if (srcMode === '160000' || dstMode === '160000') links.push(paths.at(-1)!);
  }
  return links;
}

export interface FullChange {
  changes: Changes;
  /** The exact patch approval applies, binary files included, as Git wrote it. */
  patch: Buffer;
  /** The whole readable diff, of which `changes.diff` may be the start. */
  fullDiff: string;
  /** Submodule pointers the change moves. Writing files cannot apply them. */
  gitlinks: string[];
}

export async function readChanges(worktree: string, base: string, branch: string): Promise<FullChange> {
  const empty: Changes = { revision: null, base, branch, files: [], added: 0, removed: 0, diff: '', truncated: false, available: false };
  if (!fs.existsSync(worktree)) return { changes: empty, patch: Buffer.alloc(0), fullDiff: '', gitlinks: [] };

  const index = path.resolve(worktree, (await git(worktree, ['rev-parse', '--git-path', 'index'])).trim());
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-index-'));
  const copy = path.join(temp, 'index');
  try {
    if (fs.existsSync(index)) fs.copyFileSync(index, copy);
    const env = { GIT_INDEX_FILE: copy };
    // One snapshot: `add -A` once (it follows .gitignore), then every read
    // below comes from that same index.
    await git(worktree, ['add', '-A'], env);
    const diff = (extra: string[]) => git(worktree, ['diff', '--cached', '--no-color', '-M', ...extra, base], env);
    const [numstat, names, raw, fullDiff, patch] = await Promise.all([
      diff(['--numstat', '-z']),
      diff(['--name-status', '-z']),
      diff(['--raw', '-z']),
      diff([]),
      gitBytes(worktree, ['diff', '--cached', '--no-color', '-M', '--binary', '--full-index', base], env),
    ]);
    const statusOf = parseNameStatus(names);
    const files: ChangedFile[] = parseNumstat(numstat).map(file => ({
      ...file,
      status: statusOf.get(file.path)?.status ?? 'modified',
      previousPath: statusOf.get(file.path)?.from ?? null,
    }));
    const truncated = Buffer.byteLength(fullDiff) > DIFF_LIMIT_BYTES;
    return {
      changes: {
        revision: patch.length ? createHash('sha256').update(patch).digest('hex').slice(0, 12) : null,
        base,
        branch,
        files,
        added: files.reduce((sum, file) => sum + file.added, 0),
        removed: files.reduce((sum, file) => sum + file.removed, 0),
        diff: truncated ? Buffer.from(fullDiff).subarray(0, DIFF_LIMIT_BYTES).toString('utf8') : fullDiff,
        truncated,
        available: true,
      },
      patch,
      fullDiff,
      gitlinks: parseGitlinks(raw),
    };
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

/**
 * Only the lines the change adds, which is where a new secret would be.
 * Read hunk by hunk: inside a hunk every "+" line is added content, even one
 * that starts "+++"; outside a hunk such a line is a file header.
 */
export function addedLines(patch: string): string {
  const added: string[] = [];
  let inHunk = false;
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ') || line === 'GIT binary patch') { inHunk = false; continue; }
    if (line.startsWith('@@')) { inHunk = true; continue; }
    if (inHunk && line.startsWith('+')) added.push(line.slice(1));
  }
  return added.join('\n');
}

/** The paths a change touches: each file, and the old name of each rename. */
export function touchedPaths(files: ChangedFile[]): string[] {
  return [...new Set(files.flatMap(file => (file.previousPath ? [file.path, file.previousPath] : [file.path])))];
}

/**
 * The project's own uncommitted work, staged or not, in any of these paths.
 * Approval must not write over it. Read with -z, so names are taken literally.
 */
export async function projectEditsIn(root: string, files: string[]): Promise<string[]> {
  if (!files.length) return [];
  const status = await git(root, ['status', '--porcelain', '-z', '-uall', '--', ...files.map(file => `:(literal)${file}`)]);
  const found: string[] = [];
  const fields = status.split('\0');
  for (let i = 0; i < fields.length && fields[i];) {
    const entry = fields[i++];
    const code = entry.slice(0, 2);
    found.push(entry.slice(3));
    // A rename's entry is followed by its old name.
    if (code.includes('R') || code.includes('C')) found.push(fields[i++]);
  }
  return [...new Set(found.filter(file => files.includes(file)))];
}

async function withPatchFile<T>(patch: Buffer, use: (file: string) => Promise<T>): Promise<T> {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-patch-'));
  const file = path.join(temp, 'change.patch');
  try {
    fs.writeFileSync(file, patch);
    return await use(file);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

const firstLine = (error: unknown, fallback: string) => ((error as { stderr?: string }).stderr ?? String(error)).trim().split('\n')[0] || fallback;

/** Whether the patch applies to the project as it is now; the reason when it does not. */
export async function checkApplies(root: string, patch: Buffer): Promise<string | null> {
  return withPatchFile(patch, async file => {
    try {
      await git(root, ['apply', '--check', '--binary', file]);
      return null;
    } catch (error) {
      return firstLine(error, 'The change does not apply to the project as it is now');
    }
  });
}

/** True when the project already holds exactly this change: it applies in reverse. */
export async function alreadyApplied(root: string, patch: Buffer): Promise<boolean> {
  return withPatchFile(patch, async file => {
    try {
      await git(root, ['apply', '--check', '--reverse', '--binary', file]);
      return true;
    } catch {
      return false;
    }
  });
}

/** Writes the patch into the project's files. It does not stage, commit or merge. */
export async function applyToProject(root: string, patch: Buffer): Promise<void> {
  await withPatchFile(patch, file => git(root, ['apply', '--binary', file]));
}
