// Starting, stopping and checking the background workers that run session
// turns, on a real computer. Tests use stand-ins for these.

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentEnv, runCommand } from '../providers/detect.js';
import type { SessionDeps } from './service.js';

/** ACP's own entry point, whether it runs built (`.js`) or from the sources (`.ts`). */
function entryPoint(): string {
  const built = fileURLToPath(new URL('../cli/main.js', import.meta.url));
  return fs.existsSync(built) ? built : fileURLToPath(new URL('../cli/main.ts', import.meta.url));
}

type Env = Record<string, string | undefined>;

/**
 * How to start the worker for `sessionId`. Inside the desktop app
 * `execPath` is the app's own binary. Its RunAsNode fuse is off, so it
 * cannot be used as a general Node; it is started in its worker mode
 * instead, which accepts only a session id and runs acp's own entry
 * (desktop/src/core/worker.ts). In development Electron also needs the
 * app's folder, which the desktop app passes as ACP_DESKTOP_APP.
 */
export function workerLaunch(sessionId: string, host: { execPath: string; execArgv: string[]; entry: string; env: Env; electron: boolean }): { file: string; args: string[]; env: Env } {
  const env = { ...host.env };
  // Discovery is decided once by the launcher, before project configuration is loaded.
  for (const key of Object.keys(env)) if (['ACP_DESKTOP_DISCOVERY', 'ACP_DESKTOP_APP'].includes(key.toUpperCase())) delete env[key];
  if (!host.electron) return { file: host.execPath, args: [...host.execArgv, host.entry, 'sessions:work', sessionId], env };
  const appFolder = host.env.ACP_DESKTOP_APP;
  delete env.ELECTRON_RUN_AS_NODE;
  return { file: host.execPath, args: [...(appFolder ? [appFolder] : []), '--acp-session-worker', sessionId], env };
}

export function realSessionDeps(where: { root: string; dataDir: string }, list: ProcessLister = listProcesses): SessionDeps {
  return {
    run: runCommand,
    settle: () => settleOwnGroup(),
    startWorker(sessionId, turn) {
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
        const child = spawn(launch.file, [...launch.args, ...(turn ? [String(turn)] : [])], {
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

/**
 * Called by the worker once its agent has returned, so a turn ends only when
 * the agent and anything it started have exited. Whatever is left is asked
 * to stop, then forced. True only when a listing shows nothing left; a
 * listing that cannot be read never confirms an exit.
 */
export async function settleOwnGroup(options: { graceMs?: number; pollMs?: number; list?: ProcessLister } = {}): Promise<boolean> {
  // On Windows the runner already ends the whole tree with taskkill /T.
  if (process.platform === 'win32') return true;
  const graceMs = options.graceMs ?? 5000;
  const pollMs = options.pollMs ?? 200;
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
