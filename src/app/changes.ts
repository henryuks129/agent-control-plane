// What a thread changed, read from Git, and how an approved change reaches
// the project.
//
// A thread works in its own worktree. Its change is everything that differs
// from the commit it started from: its commits, edits not yet committed and
// new files. That is read through a temporary copy of the worktree's index,
// so looking never stages anything in the agent's worktree.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ChangedFile, Changes } from './contracts.js';

const exec = promisify(execFile);
const MAX_BUFFER = 64 * 1024 * 1024;

/** The diff the page receives is cut here; the full change is still what approval applies. */
export const DIFF_LIMIT_BYTES = 400_000;

async function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  return (await exec('git', args, { cwd, maxBuffer: MAX_BUFFER, env: env ? { ...process.env, ...env } : undefined })).stdout;
}

/** A diff of the worktree against `base`, with new files, computed in a throwaway index. */
async function worktreeDiff(worktree: string, base: string, extra: string[]): Promise<string> {
  const index = path.resolve(worktree, (await git(worktree, ['rev-parse', '--git-path', 'index'])).trim());
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-index-'));
  const copy = path.join(temp, 'index');
  try {
    if (fs.existsSync(index)) fs.copyFileSync(index, copy);
    const env = { GIT_INDEX_FILE: copy };
    // `add -A` follows .gitignore, so ignored files (dependencies, builds) stay out.
    await git(worktree, ['add', '-A'], env);
    return await git(worktree, ['diff', '--cached', '--no-color', '-M', ...extra, base], env);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

const STATUS: Record<string, ChangedFile['status']> = { A: 'added', M: 'modified', D: 'deleted', R: 'renamed' };

export interface FullChange {
  changes: Changes;
  /** The patch approval applies, binary files included. */
  patch: string;
}

export async function readChanges(worktree: string, base: string, branch: string): Promise<FullChange> {
  const empty: Changes = { revision: null, base, branch, files: [], added: 0, removed: 0, diff: '', truncated: false, available: false };
  if (!fs.existsSync(worktree)) return { changes: empty, patch: '' };
  const [numstat, names, diff, patch] = await Promise.all([
    worktreeDiff(worktree, base, ['--numstat']),
    worktreeDiff(worktree, base, ['--name-status']),
    worktreeDiff(worktree, base, []),
    worktreeDiff(worktree, base, ['--binary', '--full-index']),
  ]);
  const statusOf = new Map<string, ChangedFile['status']>();
  for (const line of names.split('\n').filter(Boolean)) {
    const [code, ...paths] = line.split('\t');
    statusOf.set(paths.at(-1)!, STATUS[code[0]] ?? 'modified');
  }
  const files: ChangedFile[] = numstat.split('\n').filter(Boolean).map(line => {
    const [added, removed, ...rest] = line.split('\t');
    // A rename shows as "old => new" or "{a => b}/c"; the new name is what lands in the project.
    const file = rest.join('\t').replace(/\{[^}]* => ([^}]*)\}/, '$1').replace(/^.* => /, '');
    const binary = added === '-';
    return { path: file, added: binary ? 0 : Number(added), removed: binary ? 0 : Number(removed), binary, status: statusOf.get(file) ?? 'modified' };
  });
  const truncated = Buffer.byteLength(diff) > DIFF_LIMIT_BYTES;
  return {
    changes: {
      revision: patch ? createHash('sha256').update(patch).digest('hex').slice(0, 12) : null,
      base,
      branch,
      files,
      added: files.reduce((sum, file) => sum + file.added, 0),
      removed: files.reduce((sum, file) => sum + file.removed, 0),
      diff: truncated ? Buffer.from(diff).subarray(0, DIFF_LIMIT_BYTES).toString('utf8') : diff,
      truncated,
      available: true,
    },
    patch,
  };
}

/** Only the lines the change adds, which is where a new secret would be. */
export function addedLines(patch: string): string {
  return patch.split('\n').filter(line => line.startsWith('+') && !line.startsWith('+++')).map(line => line.slice(1)).join('\n');
}

/** The project's own uncommitted work in any of these files. Approval must not write over it. */
export async function projectEditsIn(root: string, files: string[]): Promise<string[]> {
  const status = await git(root, ['status', '--porcelain', '-uall', '--', ...files]);
  return status.split('\n').filter(Boolean).map(line => line.slice(3).replace(/^.* -> /, '')).filter(file => files.includes(file));
}

async function withPatchFile<T>(patch: string, use: (file: string) => Promise<T>): Promise<T> {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-patch-'));
  const file = path.join(temp, 'change.patch');
  try {
    fs.writeFileSync(file, patch);
    return await use(file);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

/** Whether the patch applies to the project as it is now; the reason when it does not. */
export async function checkApplies(root: string, patch: string): Promise<string | null> {
  return withPatchFile(patch, async file => {
    try {
      await git(root, ['apply', '--check', '--binary', file]);
      return null;
    } catch (error) {
      const stderr = (error as { stderr?: string }).stderr ?? String(error);
      return stderr.trim().split('\n')[0] || 'The change does not apply to the project as it is now';
    }
  });
}

/** Writes the patch into the project's files. It does not stage, commit or merge. */
export async function applyToProject(root: string, patch: string): Promise<void> {
  await withPatchFile(patch, file => git(root, ['apply', '--binary', file]));
}
