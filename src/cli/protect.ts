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
import { lockGitRepository, LockBusy } from '../skills/import.js';
import { addIgnoreLine } from '../skills/files.js';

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

/**
 * The entries of `folder` that show it is not acp's, or none when it is:
 * missing or empty, already marked with acp's own ignore-all list, or as acp
 * left it before it marked its folders (a data folder with its database or
 * token; a worktree folder holding only Git worktrees).
 */
function othersFiles(folder: string, kind: 'data' | 'worktree'): string[] {
  let entries: string[];
  try { entries = fs.readdirSync(folder); } catch { return []; }
  const marked = () => { try { return fs.readFileSync(path.join(folder, '.gitignore'), 'utf8').split(/\r?\n/).includes('*'); } catch { return false; } };
  if (entries.length === 0 || marked()) return [];
  if (kind === 'data') return entries.includes('acp.sqlite') || entries.includes(TOKEN_FILE) ? [] : entries;
  return entries.filter(entry => entry !== '.DS_Store' && !fs.existsSync(path.join(folder, entry, '.git')));
}

const quoted = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;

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
  const settings = [{ folder: folders.dataDir, name: 'ACP_DATA_DIR', kind: 'data' as const }, { folder: folders.worktreeDir, name: 'ACP_WORKTREE_DIR', kind: 'worktree' as const }];
  for (const { folder, name, kind } of settings) {
    const relative = path.relative(top, realPath(folder));
    if (relative === '') {
      throw new Error(`${name} names the repository's top folder (${top}). acp keeps everything in its folders out of Git, so it would hide every new file in this project, and its API token would sit beside them; acp did not start.\n`
        + `Set ${name} to a folder of its own, such as ${kind === 'data' ? '.data' : 'worktrees'}, or to one outside this project.`);
    }
    if (relative.startsWith('..') || path.isAbsolute(relative)) continue;
    const theirs = othersFiles(folder, kind);
    if (theirs.length > 0) {
      const shown = relative.split(path.sep).join('/');
      throw new Error(`${name} names ${shown}/, which already holds files that are not acp's (${theirs.slice(0, 3).join(', ')}${theirs.length > 3 ? ', …' : ''}). acp keeps everything in its folders out of Git, so new files added there would be hidden from Git; acp did not start.\n`
        + `Set ${name} to a new or empty folder, such as ${kind === 'data' ? '.data' : 'worktrees'}, or to one outside this project.`);
    }
  }

  const inside = [folders.dataDir, folders.worktreeDir]
    .map(folder => path.relative(top, realPath(folder)))
    .filter(relative => relative && !relative.startsWith('..') && !path.isAbsolute(relative));
  const lines = [...new Set(inside.map(ignoreLine))];

  const present = () => { try { return fs.readFileSync(file, 'utf8').split(/\r?\n/); } catch { return []; } };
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
      addIgnoreLine(own, '*');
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
  const token = path.relative(top, realPath(path.join(folders.dataDir, TOKEN_FILE))).split(path.sep).join('/');
  for (const relative of [...new Set(inside)]) {
    const shown = relative.split(path.sep).join('/');
    const { stdout } = await exec('git', ['ls-files', '-z', '--', shown], { cwd: top });
    const tracked = stdout.split('\0').filter(Boolean);
    if (tracked.length === 0) continue;
    if (tracked.includes(token)) {
      warnings.push(`Git tracks acp's API token (${token}). An ignore list does not stop that, and anyone who can read this repository may have it. `
        + `To fix it: stop acp; untrack it with git rm --cached -- ${quoted(token)} and commit; delete the file, so acp makes a new token when it next starts; `
        + 'and treat the old token as exposed: if it was ever pushed, it stays in the history.');
    }
    const others = tracked.filter(name => name !== token);
    if (others.length > 0) {
      warnings.push(`Git tracks ${others.length} file${others.length === 1 ? '' : 's'} in acp's folder ${shown}/. Untrack ${others.length === 1 ? 'it' : 'them'} with git rm -r --cached -- ${quoted(shown)} and commit.`);
    }
  }
  return warnings;
}
