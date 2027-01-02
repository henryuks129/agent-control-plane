// Starting, stopping and checking the background workers that run session
// turns, on a real computer. Tests use stand-ins for these.

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentEnv, runCommand } from '../providers/detect.js';
import type { AskedBy, AskTool, StartedTool } from './ask.js';
import { serveAsk } from './ask-server.js';
import type { SessionDeps } from './service.js';

/** ACP's own entry point, whether it runs built (`.js`) or from the sources (`.ts`). */
function entryPoint(): string {
  const built = fileURLToPath(new URL('../cli/main.js', import.meta.url));
  return fs.existsSync(built) ? built : fileURLToPath(new URL('../cli/main.ts', import.meta.url));
}

type Env = Record<string, string | undefined>;
interface Host { execPath: string; execArgv: string[]; entry: string; env: Env; electron: boolean; platform: NodeJS.Platform }

/**
 * How to start the worker for `sessionId`. Inside the desktop app
 * `execPath` is the app's own binary. Its RunAsNode fuse is off, so it
 * cannot be used as a general Node; it is started in its worker mode
 * instead, which accepts only a session id and runs acp's own entry
 * (desktop/src/core/worker.ts). In development Electron also needs the
 * app's folder, which the desktop app passes as ACP_DESKTOP_APP, and the
 * app's own binary as ACP_DESKTOP_EXEC.
 */
export function workerLaunch(sessionId: string, host: Omit<Host, 'platform'>): { file: string; args: string[]; env: Env } {
  const env = { ...host.env };
  // Discovery is decided once by the launcher, before project configuration is loaded.
  for (const key of Object.keys(env)) if (['ACP_DESKTOP_DISCOVERY', 'ACP_DESKTOP_APP', 'ACP_DESKTOP_EXEC'].includes(key.toUpperCase())) delete env[key];
  if (!host.electron) return { file: host.execPath, args: [...host.execArgv, host.entry, 'sessions:work', sessionId], env };
  const appFolder = host.env.ACP_DESKTOP_APP;
  // The server runs in a utility process, whose execPath on macOS is a helper
  // app that never loads acp's main script; the desktop app names its own.
  const app = host.env.ACP_DESKTOP_EXEC || host.execPath;
  delete env.ELECTRON_RUN_AS_NODE;
  return { file: app, args: [...(appFolder ? [appFolder] : []), '--acp-session-worker', sessionId], env };
}

// Codex starts a tool with only a few variables of its own, and Electron on Linux cannot start without a display.
const DISPLAY_VARIABLES = ['DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'XDG_RUNTIME_DIR'];

/**
 * How an agent starts the tool that asks the person. In the desktop app this
 * too is a mode of the app's own binary. On Windows that binary passes nothing
 * over standard input and output, so it cannot be started as the tool.
 */
export function askLaunch(by: AskedBy, host: Host): StartedTool | undefined {
  const turn = [by.dataDir, by.sessionId, String(by.turn), by.launch];
  if (!host.electron) return { command: host.execPath, args: [...host.execArgv, host.entry, 'sessions:ask', ...turn] };
  if (host.platform === 'win32') return undefined;
  const appFolder = host.env.ACP_DESKTOP_APP;
  const display = host.platform === 'linux' ? DISPLAY_VARIABLES.flatMap(key => (host.env[key] ? [[key, host.env[key]]] : [])) : [];
  return {
    command: host.env.ACP_DESKTOP_EXEC || host.execPath,
    args: [...(appFolder ? [appFolder] : []), '--acp-session-ask', ...turn],
    ...(display.length ? { env: Object.fromEntries(display) } : {}),
  };
}

/** The tool for one turn: a program the agent starts, or else served by this worker. */
export const askToolFor = async (by: AskedBy, host: Host): Promise<AskTool | undefined> => askLaunch(by, host) ?? serveAsk(by);

/** `spawnWorker` stands in for spawn in tests. */
export function realSessionDeps(where: { root: string; dataDir: string }, list: ProcessLister = listProcesses, spawnWorker: typeof spawn = spawn, settleWaitMs?: number): SessionDeps {
  return {
    run: runCommand,
    // The worker keeps checking until its agent and all it started are
    // confirmed gone: with the app closed, nothing else would end the turn
    // and start what waits behind it. On Windows it is also all that holds
    // the turn (there is no process group to outlive it). acp stop can still
    // end it.
    settle: agent => holdUntilSettled(() => settleOwnGroup({ agent, list }), settleWaitMs),
    // The agent starts it in the session's worktree, so the data folder is given in full.
    askTool: (sessionId, turn, launch) => askToolFor({ dataDir: path.resolve(where.dataDir), sessionId, turn, launch },
      { execPath: process.execPath, execArgv: process.execArgv, entry: entryPoint(), env: process.env, electron: Boolean(process.versions.electron), platform: process.platform }),
    startWorker(sessionId, turn, launchId) {
      // The worker's own errors (not the agent's output) go to a file beside
      // the session's log, so a worker that fails can be diagnosed.
      const folder = path.join(where.dataDir, 'sessions', sessionId);
      fs.mkdirSync(folder, { recursive: true });
      const errors = fs.openSync(path.join(folder, 'worker-errors.log'), 'a');
      try {
        // Detached: the worker keeps going after the command that started it
        // exits, and leads its own process group, so stopping the group also
        // stops the agent it started. execArgv carries a loader such as tsx
        // when ACP runs from its sources.
        // Without ACP_API_TOKEN: the token is for the person's own tools.
        const launch = workerLaunch(sessionId, { execPath: process.execPath, execArgv: process.execArgv, entry: entryPoint(), env: agentEnv(), electron: Boolean(process.versions.electron) });
        const child = spawnWorker(launch.file, [...launch.args, ...(turn ? [String(turn), ...(launchId ? [launchId] : [])] : [])], {
          cwd: where.root,
          env: launch.env,
          detached: true,
          stdio: ['ignore', 'ignore', errors],
          windowsHide: true,
        });
        child.on('error', () => {});
        child.unref();
        return child.pid;
      } finally {
        fs.closeSync(errors);
      }
    },
    stopProcess(pid, force) {
      if (process.platform === 'win32') {
        // On Windows a process group cannot be signalled; end the whole tree.
        // Waited for, so the check that follows sees taskkill's result.
        spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
        return;
      }
      const signal = force ? 'SIGKILL' : 'SIGTERM';
      try {
        process.kill(-pid, signal);
      } catch {
        try { process.kill(pid, signal); } catch { /* already gone */ }
      }
    },
    isAlive(pid) {
      // The worker leads its own process group, so the group lives on while
      // anything it started does, even after the worker itself has exited.
      // Windows has no groups to ask; taskkill /T ends the tree there.
      if (process.platform === 'win32') {
        try {
          process.kill(pid, 0);
          return true;
        } catch (error) {
          // EPERM: it exists but belongs to someone else.
          return (error as NodeJS.ErrnoException).code === 'EPERM';
        }
      }
      try {
        process.kill(-pid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
      }
      // The group exists, but it may hold only zombies, which have exited.
      // When the listing cannot be read the group is taken as still running.
      const running = runningInGroup(pid, list);
      return running === undefined || running.length > 0;
    },
  };
}

export interface ProcessRow { pid: number; group: number; state: string }
/** Every process on the computer, or undefined when the listing cannot be read. */
export type ProcessLister = () => ProcessRow[] | undefined;

export const listProcesses: ProcessLister = () => {
  const listing = spawnSync('ps', ['-A', '-o', 'pid=,pgid=,stat='], { encoding: 'utf8' });
  if (listing.error || listing.status !== 0) return undefined;
  return listing.stdout.split('\n')
    .map(line => line.trim().split(/\s+/))
    .filter(fields => fields.length >= 3)
    .map(([pid, group, state]) => ({ pid: Number(pid), group: Number(group), state }))
    // The listing's own process, when it runs in the group being asked about.
    .filter(row => row.pid !== listing.pid);
};

/** The processes of `group` still running (a zombie has exited), or undefined when unknown. */
function runningInGroup(group: number, list: ProcessLister, except: number[] = []): number[] | undefined {
  const rows = list();
  if (!rows) return undefined;
  return rows.filter(row => row.group === group && !row.state.startsWith('Z') && !except.includes(row.pid)).map(row => row.pid);
}

/** Asks `check` again every `waitMs` until it confirms. */
export async function holdUntilSettled(check: () => Promise<boolean>, waitMs = 10_000): Promise<boolean> {
  while (!(await check())) await new Promise(resolve => setTimeout(resolve, waitMs));
  return true;
}

/** One process: its ID, its parent's, and when it started (a Windows file time), which tells two holders of one ID apart. */
export interface TreeRow { pid: number; parent: number; created: string }
/** Every process with its parent, or undefined when the listing cannot be read. */
export type TreeLister = () => TreeRow[] | undefined;

/** The rows `listWindowsTree` prints, without `self`: the listing's own process, which has exited by the time it is read. */
export function parseWindowsTree(stdout: string, self?: number): TreeRow[] {
  return stdout.split(/\r?\n/)
    .map(line => line.trim().split(/\s+/))
    .filter(fields => fields.length >= 3 && Number.isInteger(Number(fields[0])) && Number.isInteger(Number(fields[1])) && /^\d+$/.test(fields[2]))
    .map(([pid, parent, created]) => ({ pid: Number(pid), parent: Number(parent), created }))
    .filter(row => row.pid !== self);
}

export const listWindowsTree: TreeLister = () => {
  const listing = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $(if ($_.CreationDate) { $_.CreationDate.ToFileTimeUtc() } else { 0 })" }'], { encoding: 'utf8', windowsHide: true, timeout: 30_000 });
  if (listing.error || listing.status !== 0) return undefined;
  return parseWindowsTree(listing.stdout, listing.pid);
};

/**
 * Ends each listed process only if the process now holding its ID started
 * when the listed one did: an ID handed to a new process meanwhile is left
 * alone. Each match is the process instance itself, ended where it was found.
 */
export function endWindowsProcesses(rows: TreeRow[]): void {
  if (rows.length === 0) return;
  const wanted = rows.map(row => `'${row.pid}:${row.created}'`).join(',');
  const script = `$wanted = @(${wanted}); Get-CimInstance Win32_Process | Where-Object { $_.CreationDate -and ($wanted -contains ("{0}:{1}" -f $_.ProcessId, $_.CreationDate.ToFileTimeUtc())) } | Invoke-CimMethod -MethodName Terminate | Out-Null`;
  // Waited for, so the listing that follows sees the result.
  spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { stdio: 'ignore', windowsHide: true, timeout: 60_000 });
}

/**
 * What the worker and its agent left running on Windows, which has no
 * process groups: the worker's descendants, and those of its agent, which
 * may have exited first. A process keeps its exited parent's ID, so the
 * agent's helpers are still found by it. An agent ID that now names a
 * process the worker did not start (the ID was reused) is not followed.
 */
function windowsLeftovers(rows: TreeRow[], agent?: number): TreeRow[] {
  const roots = [process.pid];
  const agentRow = agent === undefined ? undefined : rows.find(row => row.pid === agent);
  if (agent !== undefined && (!agentRow || agentRow.parent === process.pid)) roots.push(agent);
  const found = new Set<number>(agentRow && roots.includes(agentRow.pid) ? [agentRow.pid] : []);
  for (const queue = [...roots]; queue.length > 0;) {
    const parent = queue.shift()!;
    for (const row of rows) {
      if (row.parent === parent && row.pid !== process.pid && !found.has(row.pid)) { found.add(row.pid); queue.push(row.pid); }
    }
  }
  return rows.filter(row => found.has(row.pid));
}

/**
 * Called by the worker once its agent has returned, so a turn ends only when
 * the agent and anything it started have exited. Whatever is left is asked
 * to stop, then forced. True only when a listing shows nothing left; a
 * listing that cannot be read never confirms an exit. On Windows the agent's
 * process tree is listed (`agent`: its process ID) and what is left is ended
 * with taskkill.
 */
export async function settleOwnGroup(options: { graceMs?: number; pollMs?: number; list?: ProcessLister; platform?: NodeJS.Platform; agent?: number; tree?: TreeLister; end?: (rows: TreeRow[]) => void } = {}): Promise<boolean> {
  const graceMs = options.graceMs ?? 5000;
  const pollMs = options.pollMs ?? 200;
  if ((options.platform ?? process.platform) === 'win32') {
    const tree = options.tree ?? listWindowsTree;
    const end = options.end ?? endWindowsProcesses;
    const left = () => { const rows = tree(); return rows && windowsLeftovers(rows, options.agent); };
    let rest = left();
    if (rest === undefined) return false;
    if (rest.length === 0) return true;
    end(rest);
    for (let waited = 0; ; waited += pollMs) {
      rest = left();
      if (rest === undefined) return false;
      if (rest.length === 0) return true;
      if (waited >= graceMs) return false;
      await new Promise(resolve => setTimeout(resolve, pollMs));
    }
  }
  const list = options.list ?? listProcesses;
  const others = () => runningInGroup(process.pid, list, [process.pid]);
  for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
    let left = others();
    if (left === undefined) return false;
    if (left.length === 0) return true;
    for (const pid of left) { try { process.kill(pid, signal); } catch { /* already gone */ } }
    for (let waited = 0; waited < graceMs && left.length > 0; waited += pollMs) {
      await new Promise(resolve => setTimeout(resolve, pollMs));
      left = others();
      if (left === undefined) return false;
    }
    if (left.length === 0) return true;
  }
  return false;
}
