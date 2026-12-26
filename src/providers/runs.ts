// Finds and removes what `acp run` leaves behind.
//
// Every run keeps its worktree and branch so the user can review the work.
// Left alone they pile up, so ACP can list them and remove the ones that
// are over and hold nothing. A run that holds work is never removed unless the user names
// it and says so.

import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

// Only branches `acp run` creates. Task worktrees and the user's own
// branches are not ACP runs and are never touched.
const RUN_BRANCH = 'acp/run-';

export interface RunInfo {
  /** The run's name, for example `run-mwf3d693`. */
  id: string;
  branch: string;
  /** Missing when the folder was already deleted and only the branch is left. */
  worktree?: string;
  /** Files changed or added in the worktree and not committed. */
  uncommitted: number;
  /** Commits on the run's branch that no other branch has. */
  commits: number;
  /** Files Git ignores that may be the run's output (see `rebuildable`). */
  ignored: number;
  /**
   * `working`: the acp process running it is still running. `unknown`: that
   * process stopped without saying the run was over, or the system could not
   * be asked, so the agent may still be at work. `finished`: neither.
   */
  state: 'finished' | 'working' | 'unknown';
  /** Why the state is not `finished`, for the user. */
  why?: string;
}

export const holdsWork = (run: RunInfo) => run.uncommitted > 0 || run.commits > 0 || run.ignored > 0;

// The mark a running run leaves in its worktree's own Git folder: not a file
// of the worktree, so it is never listed as a change or committed, and Git
// deletes it with the worktree.
export const RUN_MARK = 'acp-run.json';

// Ignored folders a package manager or tool fills again on its own, and
// files the system drops in any folder. Told apart by name, and only when Git
// already ignores them: anything else ignored (a log, a build, a report) may
// be the only result of the run, so it is kept for the user to look at.
const REBUILDABLE = new Set(['node_modules', 'bower_components', '.pnpm-store', '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.tox', '.gradle', '.DS_Store', 'Thumbs.db']);
// Where ACP copies design skills into a worktree, each copy with this marker.
const SKILL_FOLDERS = ['.claude/skills', '.agents/skills'];
const SKILL_MARKER = '.acp-attached';

function rebuildable(worktree: string, file: string): boolean {
  const parts = file.replace(/\/$/, '').split('/');
  if (parts.some(part => REBUILDABLE.has(part))) return true;
  // ACP's own copy of a design skill, as `attachSkills` leaves it.
  const folder = SKILL_FOLDERS.find(root => file.startsWith(`${root}/`));
  if (!folder) return false;
  const name = file.slice(folder.length + 1).split('/')[0];
  return Boolean(name) && fs.existsSync(path.join(worktree, folder, name, SKILL_MARKER));
}

// The following two functions mirror the process start-time check of the
// approval lock that is still under review, kept here until it lands so
// the two can then share one copy.

/**
 * When the process with this number started, as the system reports it;
 * null when no process has the number (a zombie counts as exited), and
 * undefined when the system could not be asked.
 */
export function processStarted(pid: number, platform: NodeJS.Platform = process.platform): string | null | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (platform === 'win32') {
    const listing = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; if ($p -and $p.CreationDate) { $p.CreationDate.ToFileTimeUtc() }`], { encoding: 'utf8', windowsHide: true, timeout: 30_000 });
    if (listing.error || listing.status !== 0) return undefined;
    return listing.stdout.trim() || null;
  }
  const listing = spawnSync('ps', ['-o', 'stat=,lstart=', '-p', String(pid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } });
  if (listing.error) return undefined;
  const text = listing.stdout.trim();
  // ps exits 1 with no output when no process has the number.
  if (!text) return listing.status === 1 || listing.status === 0 ? null : undefined;
  const [state, ...started] = text.split(/\s+/);
  return state.startsWith('Z') ? null : started.join(' ');
}

async function markFile(worktree: string): Promise<string> {
  return path.join((await git(worktree, ['rev-parse', '--absolute-git-dir'])).trim(), RUN_MARK);
}

/**
 * Marks the run in `worktree` as being worked on by this process, until
 * `end`. The mark names the process by its number and start time, so another
 * acp (after a restart, say) can tell it is live, and a later process given
 * the same number is not taken for it.
 */
export async function markRunLive(worktree: string): Promise<{ end(): Promise<void> }> {
  const file = await markFile(worktree);
  const started = processStarted(process.pid);
  // Without a start time a reused number could pass for this process; the
  // mark still says the run is not known to be over.
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, started: started ?? null }));
  // The mark stays once the run is over and says so: a worktree with no mark
  // at all may be one acp created a moment ago and has not marked yet. A run
  // that throws before its own `end` is marked over when acp exits.
  const over = () => { try { fs.writeFileSync(file, JSON.stringify({ finished: true })); } catch { /* the worktree may already be gone */ } };
  process.once('exit', over);
  return { end: async () => { process.removeListener('exit', over); over(); } };
}

// A worktree with no mark is either brand new (acp marks it just after Git
// creates it) or from an acp before marks, which may still be running it. It
// counts as over only when nothing in its Git folder has changed for longer
// than any run is expected to take.
const UNMARKED_IDLE_MS = 86_400_000;

function idleFor(gitDir: string): number {
  let newest = 0;
  // `index` is left out: `git status`, as `listRuns` runs it, rewrites it.
  // A commit or checkout moves `HEAD` or appends to `logs/HEAD`.
  const files = [...fs.readdirSync(gitDir).filter(name => name !== 'index'), path.join('logs', 'HEAD')];
  for (const name of files) {
    try { newest = Math.max(newest, fs.statSync(path.join(gitDir, name)).mtimeMs); } catch { /* not there */ }
  }
  return Date.now() - newest;
}

function stateOf(markPath: string): Pick<RunInfo, 'state' | 'why'> {
  let mark: { pid?: unknown; started?: unknown; finished?: unknown };
  try { mark = JSON.parse(fs.readFileSync(markPath, 'utf8')); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return { state: 'unknown', why: 'its running mark cannot be read' };
    if (idleFor(path.dirname(markPath)) > UNMARKED_IDLE_MS) return { state: 'finished' };
    return { state: 'unknown', why: 'it has no running mark and changed in the last day, so it may have just started or be run by an older acp' };
  }
  if (mark.finished === true) return { state: 'finished' };
  const pid = typeof mark.pid === 'number' ? mark.pid : NaN;
  const now = processStarted(pid);
  if (now === undefined) return { state: 'unknown', why: 'the system could not say whether the acp running it is still running' };
  if (now !== null && typeof mark.started === 'string' && now === mark.started) return { state: 'working', why: `acp (process ${pid}) is still running it` };
  // The number is free or now names a different process: the acp that ran
  // the run is gone, but the agent it started may not be.
  return { state: 'unknown', why: 'the acp running it stopped before the run finished, and its agent may still be working' };
}

async function git(root: string, args: string[]): Promise<string> {
  return (await exec('git', args, { cwd: root, maxBuffer: 16 * 1024 * 1024 })).stdout;
}

export async function listRuns(root: string): Promise<RunInfo[]> {
  // Forget worktrees whose folders were deleted by hand, so they do not
  // appear to exist.
  await git(root, ['worktree', 'prune']);

  const worktrees = new Map<string, string>();
  let current = '';
  for (const line of (await git(root, ['worktree', 'list', '--porcelain'])).split('\n')) {
    if (line.startsWith('worktree ')) current = line.slice('worktree '.length);
    else if (line.startsWith('branch refs/heads/')) worktrees.set(line.slice('branch refs/heads/'.length), current);
  }

  const branches = (await git(root, ['for-each-ref', '--format=%(refname:short)', `refs/heads/${RUN_BRANCH}*`])).split('\n').filter(Boolean).sort();

  return Promise.all(branches.map(async branch => {
    const worktree = worktrees.get(branch);
    const exists = worktree !== undefined && fs.existsSync(worktree);
    const uncommitted = exists ? (await git(worktree, ['status', '--porcelain', '-uall'])).split('\n').filter(Boolean).length : 0;
    // `matching` lists an ignored folder such as node_modules/ once instead
    // of every file in it, and the files of a skill copy (ignored by its own
    // `*`) one by one, so each can be told apart.
    const ignored = exists
      ? (await git(worktree, ['status', '--porcelain', '-z', '--ignored=matching', '-uall'])).split('\0')
        .filter(entry => entry.startsWith('!! ')).map(entry => entry.slice(3))
        .filter(file => !rebuildable(worktree, file)).length
      : 0;
    const state = exists ? stateOf(await markFile(worktree)) : { state: 'finished' as const };
    // Commits reachable from this branch and from no other branch or remote.
    // `--all` is avoided on purpose: it also counts the HEAD of every
    // worktree, and this run's own worktree would then hide its commits.
    const commits = Number((await git(root, ['rev-list', '--count', `refs/heads/${branch}`, '--not', `--exclude=${branch}`, '--branches', '--remotes'])).trim());
    return { id: branch.slice('acp/'.length), branch, worktree: exists ? worktree : undefined, uncommitted, commits, ignored, ...state };
  }));
}

export async function removeRun(root: string, run: RunInfo): Promise<void> {
  // Never under a running agent, whoever asks.
  if (run.state === 'working') throw new Error(`${run.id} is still working: ${run.why}. Stop it first.`);
  // `--force` because the attached design skills are untracked files, which
  // Git otherwise treats as work that would be lost.
  if (run.worktree) await git(root, ['worktree', 'remove', '--force', run.worktree]);
  await git(root, ['branch', '-D', run.branch]);
}

export async function cleanRuns(root: string): Promise<{ removed: string[]; kept: RunInfo[] }> {
  const removed: string[] = [];
  const kept: RunInfo[] = [];
  // One at a time: Git locks the repository while it removes a worktree.
  for (const run of await listRuns(root)) {
    // Only a run known to be over and to hold nothing goes.
    if (run.state !== 'finished' || holdsWork(run)) kept.push(run);
    else { await removeRun(root, run); removed.push(run.id); }
  }
  return { removed, kept };
}
