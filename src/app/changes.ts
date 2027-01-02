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
  /** What the secret scan reads: the lines the change adds, from the files' real contents. */
  scan: { text: string; notChecked: string[] };
  /** New files .gitignore keeps out of the change (an ignored folder is one entry). */
  ignored: string[];
}

export async function readChanges(worktree: string, base: string, branch: string): Promise<FullChange> {
  const empty: Changes = { revision: null, base, branch, files: [], added: 0, removed: 0, diff: '', truncated: false, available: false };
  if (!fs.existsSync(worktree)) return { changes: empty, patch: Buffer.alloc(0), fullDiff: '', gitlinks: [], result: [], before: [], scan: { text: '', notChecked: [] }, ignored: [] };

  const index = path.resolve(worktree, (await git(worktree, ['rev-parse', '--git-path', 'index'])).trim());
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-index-'));
  const copy = path.join(temp, 'index');
  try {
    if (fs.existsSync(index)) {
      fs.copyFileSync(index, copy);
      // The copy keeps the index's own time. Git compares the contents of an
      // entry written in the same second as its index; a copy with a newer
      // time would make such an entry look unchanged, and a same-size edit
      // would be missing from the review.
      const { atime, mtime } = fs.statSync(index);
      fs.utimesSync(copy, atime, mtime);
    }
    // GIT_NO_REPLACE_OBJECTS: a `git replace` the agent made must not show
    // these reads another object than the one the change holds.
    const env = { GIT_INDEX_FILE: copy, GIT_NO_REPLACE_OBJECTS: '1' };
    // One snapshot: `add -A` once (it follows .gitignore), then every read
    // below comes from that same index.
    await git(worktree, ['add', '-A', '--', '.', ':(exclude).acp/local/**'], env);
    // Private inputs remain private even if the agent force-staged them.
    const paths = ['--', '.', ':(exclude).acp/local/**'];
    // --ignore-submodules=none: a person's diff.ignoreSubmodules must not hide a moved pointer from the submodule check.
    // --no-ext-diff, --no-textconv: what the review shows is the change itself, never what a configured tool prints.
    const args = (extra: string[], specs = paths) => ['diff', '--cached', '--no-ext-diff', '--no-textconv', '--no-color', '--ignore-submodules=none', '-M', ...extra, base, ...specs];
    const diff = (extra: string[], specs = paths) => git(worktree, args(extra, specs), env);
    const metadata = async (extra: string[], specs = paths) => utf8Paths(await gitBytes(worktree, args(extra, specs), env));
    const [numstat, names, raw, readable, patch, ignoredList] = await Promise.all([
      metadata(['--numstat', '-z']),
      metadata(['--name-status', '-z']),
      metadata(['--raw', '-z', '--no-abbrev']),
      diff([]),
      gitBytes(worktree, ['diff', '--cached', '--no-ext-diff', '--no-textconv', '--no-color', '--ignore-submodules=none', '-M', '--binary', '--full-index', '--src-prefix=a/', '--dst-prefix=b/', base, ...paths], env),
      gitBytes(worktree, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z', ...paths], env),
    ]);
    const statusOf = parseNameStatus(names);
    const shape = parseRaw(raw);
    const contents = await blobContents(worktree, [...shape.before, ...shape.result], env);
    const binaryAt = (file: string) => [...shape.before, ...shape.result].some(item => item.path === file && item.sha !== null && contents.get(item.sha)?.includes(0));
    let counted = parseNumstat(numstat);
    let fullDiff = readable;
    // An attribute (-diff, binary) can make Git show text as "Binary files
    // differ". Such files are shown and counted as the text they are; only a
    // file whose contents are binary is shown as binary.
    const forced = counted.filter(file => file.binary && !binaryAt(file.path) && !binaryAt(statusOf.get(file.path)?.from ?? file.path));
    if (forced.length) {
      const names = forced.flatMap(file => [file.path, statusOf.get(file.path)?.from ?? null]).filter((name): name is string => name !== null);
      const only = ['--', ...names.map(name => `:(literal)${name}`)];
      const rest = [...paths, ...names.map(name => `:(exclude,literal)${name}`)];
      const [textDiff, restDiff] = await Promise.all([diff(['--text'], only), diff([], rest)]);
      // --numstat keeps such a file binary even with --text, so each is counted from its own text diff.
      const recount = await Promise.all(forced.map(async file => {
        const specs = ['--', ...[file.path, statusOf.get(file.path)?.from].filter((name): name is string => Boolean(name)).map(name => `:(literal)${name}`)];
        return { ...file, ...countLines(await diff(['--text'], specs)), binary: false };
      }));
      counted = counted.map(file => recount.find(item => item.path === file.path) ?? file);
      fullDiff = restDiff + textDiff;
    }
    const files: ChangedFile[] = counted.map(file => ({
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
      ...shape,
      scan: addedText(shape, contents, new Map([...statusOf].filter(([, entry]) => entry.from).map(([to, entry]) => [to, entry.from!]))),
      ignored: utf8Paths(ignoredList).split('\0').filter(Boolean),
    };
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

/** Lines a unified diff adds and removes, counted inside its hunks. */
function countLines(text: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  let inHunk = false;
  for (const line of text.split('\n')) {
    if (line.startsWith('diff --git ')) { inHunk = false; continue; }
    if (line.startsWith('@@')) { inHunk = true; continue; }
    if (!inHunk) continue;
    if (line.startsWith('+')) added++;
    else if (line.startsWith('-')) removed++;
  }
  return { added, removed };
}

/** The contents of these blobs, read as Git stores them, whatever attributes or diff settings say. */
async function blobContents(worktree: string, items: Expected[], env: NodeJS.ProcessEnv): Promise<Map<string, Buffer>> {
  const shas = [...new Set(items.filter(item => item.sha !== null && item.mode !== '160000').map(item => item.sha!))];
  const out = new Map<string, Buffer>();
  if (!shas.length) return out;
  // One `cat-file --batch` for all of them, read as it streams: no process
  // per blob, and no output limit, so a file of any size is read.
  const child = spawn('git', ['cat-file', '--batch'], { cwd: worktree, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  const stderr: Buffer[] = [];
  child.stderr.on('data', chunk => stderr.push(chunk));
  const done = new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => (code === 0 ? resolve() : reject(new Error(`git cat-file failed: ${Buffer.concat(stderr).toString('utf8').trim() || `exit ${code}`}`))));
  });
  child.stdin.on('error', () => undefined);
  child.stdin.end(`${shas.join('\n')}\n`);
  let pending: Buffer = Buffer.alloc(0);
  let want: { sha: string; size: number } | null = null;
  const parts: Buffer[] = [];
  let have = 0;
  for await (const chunk of child.stdout as AsyncIterable<Buffer>) {
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    for (;;) {
      if (!want) {
        const end = pending.indexOf(0x0a);
        if (end === -1) break;
        const [sha, type, size] = pending.subarray(0, end).toString('utf8').split(' ');
        pending = pending.subarray(end + 1);
        if (type !== 'blob') throw new Error(`git cat-file: ${sha} is ${type ?? 'missing'}`);
        want = { sha, size: Number(size) };
      }
      // The blob, then one newline.
      const take = Math.min(want.size - have, pending.length);
      if (take > 0) { parts.push(pending.subarray(0, take)); have += take; pending = pending.subarray(take); }
      if (have < want.size || pending.length < 1) break;
      pending = pending.subarray(1);
      out.set(want.sha, Buffer.concat(parts));
      parts.length = 0; have = 0; want = null;
    }
  }
  await done;
  if (out.size !== shas.length) throw new Error('git cat-file did not return every changed file');
  return out;
}

const utf16 = (bytes: Buffer) => (bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff);

/**
 * Whether a file with a UTF-16 mark is UTF-16 text: an even length that
 * decodes without error and holds no U+0000. UTF-32 (whose mark starts the
 * same) and compressed data behind a mark fail, and are listed as not checked.
 */
function realUtf16(bytes: Buffer): boolean {
  if (bytes.length % 2) return false;
  try {
    const text = new TextDecoder(bytes[0] === 0xff ? 'utf-16le' : 'utf-16be', { fatal: true }).decode(bytes);
    return !text.includes('\u0000');
  } catch { return false; }
}

/** Whether the bytes are UTF-8 text; anything else (compressed data, another encoding) may hide what no reading shows. */
function validUtf8(bytes: Buffer): boolean {
  try { new TextDecoder('utf-8', { fatal: true }).decode(bytes); return true; } catch { return false; }
}

/** The bytes as UTF-16, little or big endian; a last odd byte is dropped. */
function asUtf16(bytes: Buffer, bigEndian: boolean): string {
  const even = Buffer.from(bytes.subarray(0, bytes.length - (bytes.length % 2)));
  if (bigEndian) even.swap16();
  return even.toString('utf16le');
}

/**
 * Every way the scan reads a file. The bytes one to one always (UTF-8, or
 * latin1 when either side of the change has a NUL, so an ASCII token shows
 * either way and a line both sides share reads the same). When the
 * file starts with a byte order mark or holds a NUL, also as UTF-16 in both
 * byte orders: a mark alone does not make a file UTF-16, and UTF-16 need
 * not have one. A token in any reading counts.
 */
function readings(bytes: Buffer, wide: boolean, latin: boolean): string[] {
  const out = [latin ? bytes.toString('latin1') : bytes.toString('utf8')];
  if (wide) out.push(asUtf16(bytes, false), asUtf16(bytes, true));
  return out;
}

/**
 * The lines each changed file gains, from its real contents before and
 * after. A rename is compared with its old path's contents. A file with a
 * NUL byte that is not UTF-16 with a byte order mark, and a UTF-16 file
 * with a stray last byte, is also listed as not checked, never as clean:
 * not every encoding can be read.
 */
function addedText(shape: { before: Expected[]; result: Expected[] }, contents: Map<string, Buffer>, renamedFrom: Map<string, string>): { text: string; notChecked: string[] } {
  const added: string[] = [];
  const notChecked: string[] = [];
  for (const item of shape.result) {
    if (item.sha === null || item.mode === '160000') continue;
    const after = contents.get(item.sha)!;
    // A NUL in anything but UTF-16 with a mark, or a mark in front of what
    // is not UTF-16 text, may hold text no reading shows.
    if (utf16(after) ? !realUtf16(after) : after.includes(0) || !validUtf8(after)) notChecked.push(item.path);
    const from = renamedFrom.get(item.path) ?? item.path;
    const was = shape.before.find(entry => entry.path === from);
    const old = was?.sha ? contents.get(was.sha) : undefined;
    const wide = utf16(after) || after.includes(0);
    // One encoding for both sides, so a line they share compares equal.
    const latin = after.includes(0) || Boolean(old?.includes(0));
    const now = readings(after, wide, latin);
    const then = old ? readings(old, wide, latin) : [];
    now.forEach((text, at) => {
      const seen = new Map<string, number>();
      if (then[at] !== undefined) for (const line of then[at].split('\n')) seen.set(line, (seen.get(line) ?? 0) + 1);
      for (const line of text.split('\n')) {
        const count = seen.get(line) ?? 0;
        if (count) seen.set(line, count - 1); else added.push(line);
      }
    });
  }
  return { text: added.join('\n'), notChecked };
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
