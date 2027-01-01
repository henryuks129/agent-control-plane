// Keeps acp's own folders out of the person's Git repository.
//
// By default acp keeps its data (the API token, session logs, the database)
// and its worktrees inside the project. Nothing else would tell Git to ignore
// them, so `git add -A` would stage the token and `git clean -fd` would delete
// every session. Before acp writes there, the folders are added to the
// repository's `info/exclude`. That file is never committed, so the person's
// own `.gitignore` and history are unchanged.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { lockGitRepository, LockBusy } from '../import/import.js';
import { addIgnoreLine } from '../import/files.js';

const exec = promisify(execFile);

/** Where the sessions API keeps its token (see `apiToken`). */
const TOKEN_FILE = 'api-token';
const LOCK_WAIT_MS = 2000;

/** A path as the system spells it, for a path that may not exist yet. */
function realPath(target: string): string {
  const rest: string[] = [];
  for (let current = path.resolve(target); ; current = path.dirname(current)) {
    try { return path.join(fs.realpathSync.native(current), ...rest.reverse()); } catch { /* not there yet */ }
    if (path.dirname(current) === current) return path.resolve(target);
    rest.push(path.basename(current));
  }
}

/** One folder, by its exact name, as a line of a Git ignore list: no character in it is a wildcard. */
function ignoreLine(relative: string): string {
  return `/${relative.split(path.sep).join('/').replace(/[\\*?[\]]/g, char => `\\${char}`)}/`;
}

/** Waits briefly for an import changing the same list; a lock left behind by a stopped import is not waited on for long. */
async function repositoryLock(root: string): Promise<(() => void) | null> {
  for (const until = Date.now() + LOCK_WAIT_MS; ;) {
    try { return lockGitRepository(root); } catch (error) {
      // Each line is checked again after it is written, so going ahead without the lock loses nothing.
      if (!(error instanceof LockBusy) || Date.now() > until) return null;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
}

/** Whether Git ignores a file in folder `shown` (relative to `top`), by its rules alone: whether a file there is tracked does not count. */
async function ignored(top: string, shown: string): Promise<boolean> {
  try {
    await exec('git', ['check-ignore', '-q', '--no-index', '--', `${shown}/acp-probe`], { cwd: top });
    return true;
  } catch (error) {
    // 1: not ignored. Anything else is a failure to ask, which proves nothing either way.
    if ((error as { code?: number }).code === 1) return false;
    throw new Error(`acp could not ask Git whether ${shown}/ is ignored (${error instanceof Error ? error.message : String(error)}), so it did not start.`);
  }
}

/** Entries that say nothing about who owns a folder: left by the system, or kept only so Git keeps the folder. */
const NOTHING = new Set(['.DS_Store', '.gitkeep', 'Thumbs.db', 'desktop.ini']);
/** What acp writes in its data folder, older versions included. */
const DATA_NAMES = new Set(['acp.sqlite', TOKEN_FILE, `${TOKEN_FILE}.lock`, 'memory', 'sessions', 'attachments', 'artifacts']);

/** The temporary file acp writes its list through, left if it stopped before renaming it. */
const STAGED_LIST = /^\.gitignore\.\d+\.[a-z0-9]+\.tmp$/;

class Unreadable extends Error {}

/** Outside `top`: `..` itself or a path through it. A name such as `..acp` is inside. */
const outside = (relative: string) => relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);

function emptyFolder(full: string): boolean {
  try { return fs.statSync(full).isDirectory() && fs.readdirSync(full).every(entry => NOTHING.has(entry)); } catch { return false; }
}

/** acp's own list: `*` and nothing else, so a list that brings files back is the person's. */
function marked(folder: string): boolean {
  try {
    const rules = fs.readFileSync(path.join(folder, '.gitignore'), 'utf8').split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('#'));
    return rules.length === 1 && rules[0] === '*';
  } catch { return false; }
}

/** A linked worktree: its .git file points into a repository's worktrees folder. A submodule's points into modules. */
function linkedWorktree(full: string): boolean {
  try { return /^gitdir: .*[\\/]worktrees[\\/][^\\/\r\n]+\s*$/m.test(fs.readFileSync(path.join(full, '.git'), 'utf8')); } catch { return false; }
}

/**
 * The entries of `folder` that are not acp's, or none when the folder is
 * missing, already carries acp's list, or holds only what acp writes
 * (`kinds` says which: data, worktrees, or both for a shared folder) and
 * entries that say nothing about ownership. `others` are acp's other folders,
 * which may sit inside this one.
 */
function othersFiles(folder: string, kinds: ReadonlySet<'data' | 'worktree'>, others: string[]): string[] {
  let entries: string[];
  try { entries = fs.readdirSync(folder); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    // Nothing shows whose a folder is that cannot be listed: refused, not assumed to be acp's.
    throw new Unreadable(error instanceof Error ? error.message : String(error));
  }
  if (marked(folder)) return [];
  return entries.filter(entry => {
    const full = path.join(folder, entry);
    if (NOTHING.has(entry) || STAGED_LIST.test(entry) || emptyFolder(full)) return false;
    if (others.some(other => other === full || other.startsWith(full + path.sep))) return false;
    if (kinds.has('data') && (DATA_NAMES.has(entry) || entry.startsWith('acp.sqlite-'))) return false;
    // session-*: acp's own name, kept when a worktree was removed but its folder was not.
    if (kinds.has('worktree') && (linkedWorktree(full) || /^session-[A-Za-z0-9_-]+$/.test(entry))) return false;
    return true;
  });
}

const tokenWarning = (token: string) => `Git tracks acp's API token (${token}). An ignore list does not stop that, and anyone who can read this repository may have it. `
  + `To fix it: stop acp; untrack it with git rm --cached -- ${quoted(token)} and commit; delete the file, so acp makes a new token when it next starts; `
  + 'and treat the old token as exposed: if it was ever pushed, it stays in the history.';

const quoted = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;

/** Pauses between tries, about 0.6 seconds in all: far longer than a write or a read of a small file takes. */
const PAUSES_MS = [10, 20, 40, 80, 160, 320];
/** What Windows answers when another program has the file open. */
const inUse = (error: unknown) => ['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '');

/**
 * Writes the ignore list in acp's own folder. Two acp processes starting at
 * once both write it, outside the repository lock, and Windows refuses to
 * replace a file the other one, or its Git, has open. So a refused write is
 * tried again for a moment, here only: every other list and file acp writes
 * may hold lines that are not acp's, which a second try could replace. For the
 * same reason it stops when this list holds anything but acp's line.
 */
async function writeOwnList(file: string) {
  let refused: unknown;
  for (const ms of [0, ...PAUSES_MS]) {
    if (refused) {
      await new Promise(resolve => setTimeout(resolve, ms));
      try {
        if (!fs.readFileSync(file, 'utf8').split(/\r?\n/).includes('*')) throw refused;
      } catch (error) {
        if (error === refused) throw error;
        // Not written until acp has seen whose lines the list holds; a missing one holds none.
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') continue;
      }
    }
    try { addIgnoreLine(file, '*'); return; } catch (error) {
      if (!inUse(error)) throw error;
      refused = error;
    }
  }
  throw refused;
}

/**
 * Adds acp's data and worktree folders to Git's ignore list when they are
 * inside the repository `root` belongs to. Returns warnings for the person:
 * files in those folders that Git already tracks, which an ignore list cannot
 * untrack. Throws, with a way out, when the list cannot be written, or when
 * a folder is the repository's top or already holds the person's files: acp
 * must not run with its token visible to Git, nor hide their files from it.
 * Outside Git it does nothing.
 */
export async function protectAcpFolders(root: string, folders: { dataDir: string; worktreeDir: string }): Promise<string[]> {
  let top: string;
  let file: string;
  try {
    const { stdout } = await exec('git', ['rev-parse', '--show-toplevel', '--git-path', 'info/exclude'], { cwd: root });
    const [shown, exclude] = stdout.trim().split(/\r?\n/);
    top = realPath(shown);
    file = path.resolve(root, exclude);
  } catch {
    return [];
  }

  // acp hides everything in its folders from Git, so a folder must be acp's
  // alone: the repository's top folder, or one that already holds the
  // person's files, would hide their new files too. Checked before anything
  // is written.
  const present = () => { try { return fs.readFileSync(file, 'utf8').split(/\r?\n/); } catch { return []; } };
  const token = path.relative(top, realPath(path.join(folders.dataDir, TOKEN_FILE))).split(path.sep).join('/');
  // Told even when a folder is refused: a tracked token is exposed whatever acp does next.
  const tokenTracked = !outside(token) && (await exec('git', ['ls-files', '-z', '--', token], { cwd: top })).stdout.split('\0').includes(token);
  const refuse = (message: string) => new Error(tokenTracked ? `${message}\n${tokenWarning(token)}` : message);
  const settings = [{ folder: realPath(folders.dataDir), name: 'ACP_DATA_DIR', kind: 'data' as const }, { folder: realPath(folders.worktreeDir), name: 'ACP_WORKTREE_DIR', kind: 'worktree' as const }];
  for (const { folder, name, kind } of settings) {
    const relative = path.relative(top, folder);
    if (relative === '') {
      throw refuse(`${name} names the repository's top folder (${top}). acp keeps everything in its folders out of Git, so it would hide every new file in this project, and its API token would sit beside them; acp did not start.\n`
        + `Set ${name} to a folder of its own, such as ${kind === 'data' ? '.data' : 'worktrees'}, or to one outside this project.`);
    }
    if (outside(relative)) continue;
    // Listed already, by an earlier start that stopped before marking the
    // folder: Git hides it as it is, so acp's list hides nothing more.
    if (present().includes(ignoreLine(relative))) continue;
    const kinds = new Set(settings.filter(other => other.folder === folder).map(other => other.kind));
    const others = settings.filter(other => other.folder !== folder).map(other => other.folder);
    let theirs: string[];
    try { theirs = othersFiles(folder, kinds, others); } catch (error) {
      if (!(error instanceof Unreadable)) throw error;
      throw refuse(`acp could not read ${folder} (${error.message}), which ${name} names, to check that it holds only acp's files; acp did not start.\n`
        + `Make it readable, or set ${name} to a new or empty folder.`);
    }
    if (theirs.length > 0) {
      const shown = relative.split(path.sep).join('/');
      throw refuse(`${name} names ${shown}/, which already holds files that are not acp's (${theirs.slice(0, 3).join(', ')}${theirs.length > 3 ? ', …' : ''}). acp keeps everything in its folders out of Git, so new files added there would be hidden from Git; acp did not start.\n`
        + `Move those out of ${shown}/, or set ${name} to a new or empty folder, such as ${kind === 'data' ? '.data' : 'worktrees'}, or to one outside this project.`);
    }
  }

  const inside = [folders.dataDir, folders.worktreeDir]
    .map(folder => path.relative(top, realPath(folder)))
    .filter(relative => relative && !outside(relative));
  const lines = [...new Set(inside.map(ignoreLine))];

  if (lines.some(line => !present().includes(line))) {
    const release = await repositoryLock(root);
    try {
      for (const line of lines) addIgnoreLine(file, line);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`acp could not add its folders to Git's ignore list, ${file} (${reason}). `
        + 'Without them there, Git would offer acp\'s API token, logs and worktrees as files to commit, and git clean would delete them, so acp did not start.\n'
        + `Make that file writable, or add these lines to it yourself:\n${lines.map(line => `  ${line}`).join('\n')}\n`
        + 'or set ACP_DATA_DIR and ACP_WORKTREE_DIR to folders outside this project.');
    } finally { release?.(); }
  }

  // The project's own .gitignore outranks info/exclude: a rule there such as
  // `!/.*`, or `*` then `!*/` then `!*.log`, brings acp's folders or files
  // back. A list inside acp's own folder outranks the project's, so each
  // folder gets one holding `*`, every time: asking Git about one probe name
  // cannot prove that every file acp writes there is ignored. The project's
  // .gitignore is not touched. If Git still sees the folder, acp stops.
  for (const relative of [...new Set(inside)]) {
    const shown = relative.split(path.sep).join('/');
    const own = path.join(top, relative, '.gitignore');
    try {
      fs.mkdirSync(path.dirname(own), { recursive: true });
      await writeOwnList(own);
    } catch (error) {
      throw new Error(`acp could not add ${own} (${error instanceof Error ? error.message : String(error)}), which keeps Git from offering acp's API token, logs and worktrees as files to commit, so acp did not start.\n`
        + 'Make that folder writable, or set ACP_DATA_DIR and ACP_WORKTREE_DIR to folders outside this project.');
    }
    if (!(await ignored(top, shown))) {
      throw new Error(`Git does not ignore acp's folder ${shown}/ even with ${own} in it, so acp did not start: Git would offer acp's API token, logs and worktrees as files to commit.\n`
        + `Change the .gitignore rule that brings ${shown}/ back, or set ACP_DATA_DIR and ACP_WORKTREE_DIR to folders outside this project.`);
    }
  }

  // Ignoring a file does not untrack it. Only the names are read; nothing is
  // printed from the files, and the index is left for the person to change.
  const warnings: string[] = [];
  for (const relative of [...new Set(inside)]) {
    const shown = relative.split(path.sep).join('/');
    const { stdout } = await exec('git', ['ls-files', '-z', '--', shown], { cwd: top });
    const tracked = stdout.split('\0').filter(Boolean);
    if (tracked.length === 0) continue;
    if (tracked.includes(token)) {
      warnings.push(tokenWarning(token));
    }
    const others = tracked.filter(name => name !== token);
    if (others.length > 0) {
      warnings.push(`Git tracks ${others.length} file${others.length === 1 ? '' : 's'} in acp's folder ${shown}/. Untrack ${others.length === 1 ? 'it' : 'them'} with git rm -r --cached -- ${quoted(shown)} and commit.`);
    }
  }
  return warnings;
}
