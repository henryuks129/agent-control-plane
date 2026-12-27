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

import { execFile, spawn } from 'node:child_process';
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

/** What one path must look like once the change is applied: its mode and blob, or gone. */
export interface Expected { path: string; mode: string; sha: string | null }

/** `--raw -z --no-abbrev`: the result the change leaves for every path it touches, and its submodule pointers. */
function parseRaw(text: string): { result: Expected[]; before: Expected[]; gitlinks: string[] } {
  const result: Expected[] = [];
  const before: Expected[] = [];
  const gitlinks: string[] = [];
  const fields = text.split('\0');
  for (let i = 0; i < fields.length && fields[i];) {
    const [srcMode, dstMode, srcSha, dstSha, status] = fields[i++].slice(1).split(' ');
    const paths = status[0] === 'R' || status[0] === 'C' ? [fields[i++], fields[i++]] : [fields[i++]];
    const target = paths.at(-1)!;
    if (status[0] === 'R') before.push({path: paths[0], mode: srcMode, sha: srcSha}, {path: target, mode: '000000', sha: null});
    else before.push({path: target, mode: srcMode, sha: srcMode === '000000' ? null : srcSha});
    if (srcMode === '160000' || dstMode === '160000') { gitlinks.push(target); continue; }
    // A rename's old name is gone afterwards; a copy's stays as it was.
    if (status[0] === 'R') result.push({ path: paths[0], mode: '000000', sha: null });
    result.push(status[0] === 'D' ? { path: target, mode: '000000', sha: null } : { path: target, mode: dstMode, sha: dstSha });
  }
  return { result, before, gitlinks };
}

/** Paths go over a UTF-8 JSON API; refuse names it cannot represent without changing them. */
export function utf8Paths(bytes: Buffer): string {
  const text=bytes.toString('utf8');
  if (!Buffer.from(text).equals(bytes)) throw new Error('This change has a path that is not valid UTF-8; review it with Git directly');
  return text;
}

export interface FullChange {
  changes: Changes;
  /** The exact patch approval applies, binary files included, as Git wrote it. */
  patch: Buffer;
  /** The whole readable diff, of which `changes.diff` may be the start. */
  fullDiff: string;
  /** Submodule pointers the change moves. Writing files cannot apply them. */
  gitlinks: string[];
  /** What the project must hold once this change is in it. */
  result: Expected[];
  /** The complete preimage every touched path must still match before approval. */
  before: Expected[];
}

export async function readChanges(worktree: string, base: string, branch: string): Promise<FullChange> {
  const empty: Changes = { revision: null, base, branch, files: [], added: 0, removed: 0, diff: '', truncated: false, available: false };
  if (!fs.existsSync(worktree)) return { changes: empty, patch: Buffer.alloc(0), fullDiff: '', gitlinks: [], result: [], before: [] };

  const index = path.resolve(worktree, (await git(worktree, ['rev-parse', '--git-path', 'index'])).trim());
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-index-'));
  const copy = path.join(temp, 'index');
  try {
    if (fs.existsSync(index)) fs.copyFileSync(index, copy);
    const env = { GIT_INDEX_FILE: copy };
    // One snapshot: `add -A` once (it follows .gitignore), then every read
    // below comes from that same index.
    await git(worktree, ['add', '-A', '--', '.', ':(exclude).acp/local/**'], env);
    // Private inputs remain private even if the agent force-staged them.
    const paths = ['--', '.', ':(exclude).acp/local/**'];
    // --ignore-submodules=none: a person's diff.ignoreSubmodules must not hide a moved pointer from the submodule check.
    const args = (extra: string[]) => ['diff', '--cached', '--no-textconv', '--no-color', '--ignore-submodules=none', '-M', ...extra, base, ...paths];
    const diff = (extra: string[]) => git(worktree, args(extra), env);
    const metadata = async (extra: string[]) => utf8Paths(await gitBytes(worktree, args(extra), env));
    const [numstat, names, raw, fullDiff, patch] = await Promise.all([
      metadata(['--numstat', '-z']),
      metadata(['--name-status', '-z']),
      metadata(['--raw', '-z', '--no-abbrev']),
      diff([]),
      gitBytes(worktree, ['diff', '--cached', '--no-textconv', '--no-color', '--ignore-submodules=none', '-M', '--binary', '--full-index', '--src-prefix=a/', '--dst-prefix=b/', base, ...paths], env),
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
      ...parseRaw(raw),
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
 * Approval must not write over it. Content is compared, not file times:
 * with line-ending conversion on, `git status` can list a file whose content
 * Git would store unchanged. Read with -z and literal pathspecs, so names
 * are taken as they are.
 */
export async function projectEditsIn(root: string, files: string[]): Promise<string[]> {
  if (!files.length) return [];
  const specs = ['--', ...files.map(file => `:(literal)${file}`)];
  const names = async (args: string[]) => (await git(root, [...args, ...specs])).split('\0').filter(Boolean);
  const found = [
    ...(await names(['diff', '--cached', '--ignore-submodules=none', '--no-renames', '--name-only', '-z', 'HEAD'])),
    ...(await names(['diff', '--ignore-submodules=none', '--no-renames', '--name-only', '-z'])),
    ...(await names(['ls-files', '--others', '--exclude-standard', '-z'])),
  ];
  return [...new Set(found.filter(file => files.includes(file)))];
}

// A project's apply.whitespace setting could make Git "fix" lines as it
// writes them, so the project would not get the reviewed content. Line-ending
// settings (core.autocrlf, .gitattributes) are kept: Git reads and writes
// the project's files the way that project checks them out, and the result
// is compared as Git sees it (holdsResult), not byte for byte.
const KEEP_BYTES = ['--whitespace=nowarn'];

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
export async function checkApplies(root: string, patch: Buffer, before?: Expected[]): Promise<string | null> {
  // The reviewed input exactly: content and mode of every touched path. A
  // change committed since, even outside the edited lines, means the result
  // would not be what was reviewed.
  if (before && !await holdsResult(root, before)) return 'Your project has changed these files since this thread started, for example by another approved change. Reject this change, or ask for it again in a new thread from the project as it is now';
  return withPatchFile(patch, async file => {
    try {
      await git(root, ['apply', '--check', '--binary', ...KEEP_BYTES, file]);
      return null;
    } catch (error) {
      return firstLine(error, 'The change does not apply to the project as it is now');
    }
  });
}

const ABSENT = '000000';
const FOLDER = '040000';

/**
 * What one path in the project is now, as Git would record it: its mode and
 * the blob Git would store (through the project's own filters and
 * line-ending settings), a folder, or nothing.
 */
async function stateNow(root: string, file: string, fileModes: boolean): Promise<Expected> {
  const full = path.join(root, file);
  let stat: fs.Stats;
  try { stat = fs.lstatSync(full); } catch { return { path: file, mode: ABSENT, sha: null }; }
  if (stat.isDirectory()) return { path: file, mode: FOLDER, sha: null };
  if (stat.isSymbolicLink()) {
    const sha = await new Promise<string>((resolve, reject) => {
      const child = execFile('git', ['hash-object', '--stdin'], { cwd: root }, (error, stdout) => (error ? reject(error) : resolve(stdout.trim())));
      child.stdin?.end(fs.readlinkSync(full, {encoding: 'buffer'}));
    });
    return { path: file, mode: '120000', sha };
  }
  // Where Git ignores the executable bit (core.fileMode false, as on Windows), so does this.
  const mode = fileModes && stat.mode & 0o111 ? '100755' : '100644';
  return { path: file, mode, sha: (await git(root, ['hash-object', '--', file])).trim() };
}

async function fileModes(root: string): Promise<boolean> {
  try { return (await git(root, ['config', '--bool', 'core.fileMode'])).trim() !== 'false'; } catch { return true; }
}

/** The project's paths as they are now; recorded before an approval writes, to know later whether it wrote anything. */
export async function stateOf(root: string, files: string[]): Promise<Expected[]> {
  const modes = await fileModes(root);
  return Promise.all(files.map(file => stateNow(root, file, modes)));
}

/**
 * True when every path in the project is what `expected` says: the same
 * blob and mode, a folder, or gone. A path the change removes may be a
 * folder when the change puts files under that name. A reverse-apply check
 * is not enough: Git accepts it with a warning when only a mode differs.
 */
export async function holdsResult(root: string, expected: Expected[]): Promise<boolean> {
  const modes = await fileModes(root);
  for (const item of expected) {
    const now = await stateNow(root, item.path, modes);
    if (item.mode === ABSENT) {
      const replacedByFolder = now.mode === FOLDER && expected.some(other => other.sha !== null && other.path.startsWith(`${item.path}/`));
      if (now.mode !== ABSENT && !replacedByFolder) return false;
      continue;
    }
    const mode = modes ? item.mode : item.mode.replace('100755', '100644');
    if (now.mode !== mode || now.sha !== item.sha) return false;
  }
  return true;
}

/** Writes the patch into the project's files. It does not stage, commit or merge. */
/**
 * Writes the patch into the project's files. It does not stage, commit or merge.
 *
 * Git writes the files in a child process, which outlives this one if this
 * one is killed (on macOS and Linux; on Windows Node runs it in this
 * process's job, which ends with it). `onStarted` records that child before it can write
 * anything: Git reads its patch from its input, and gets it only once
 * `onStarted` has returned. If this process dies before then, Git reads an
 * empty input and writes nothing; if `onStarted` throws, Git is stopped
 * before it gets the patch.
 */
export async function applyToProject(root: string, patch: Buffer, options: { command?: string[]; onStarted?: (pid: number) => void } = {}): Promise<void> {
  const [file, ...prefix] = options.command ?? ['git'];
  // Git's messages go to a file, not a pipe: if this process is killed, a
  // pipe to it would end Git (SIGPIPE) the moment Git wrote a warning, part
  // way through writing the project.
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-apply-'));
  const messages = path.join(temp, 'stderr');
  const fd = fs.openSync(messages, 'w');
  try {
    const child = spawn(file, [...prefix, 'apply', '--binary', ...KEEP_BYTES], { cwd: root, stdio: ['pipe', 'ignore', fd], windowsHide: true });
    const input = child.stdin!;
    // A write error on Git's input is the same failure as Git's own exit.
    input.on('error', () => {});
    const exited = new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('close', code => resolve(code)); });
    try {
      await new Promise<void>((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
      options.onStarted?.(child.pid!);
    } catch (error) {
      input.destroy();
      child.kill();
      await exited.catch(() => null);
      throw error;
    }
    input.end(patch);
    const code = await exited;
    if (code !== 0) {
      const stderr = fs.readFileSync(messages, 'utf8').slice(0, 64_000);
      throw Object.assign(new Error(`git apply failed: ${stderr.trim().split('\n')[0] || `exit ${code}`}`), { stderr });
    }
  } finally {
    fs.closeSync(fd);
    fs.rmSync(temp, { recursive: true, force: true });
  }
}
