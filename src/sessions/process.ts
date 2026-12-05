// Starting, stopping and checking the background workers that run session
// turns, on a real computer. Tests use stand-ins for these.

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCommand } from '../providers/detect.js';
import type { SessionDeps } from './service.js';

/** ACP's own entry point, whether it runs built (`.js`) or from the sources (`.ts`). */
function entryPoint(): string {
  const built = fileURLToPath(new URL('../cli/main.js', import.meta.url));
  return fs.existsSync(built) ? built : fileURLToPath(new URL('../cli/main.ts', import.meta.url));
}

export function realSessionDeps(where: { root: string; dataDir: string }): SessionDeps {
  return {
    run: runCommand,
    settle: () => settleOwnGroup(),
    startWorker(sessionId) {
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
        const child = spawn(process.execPath, [...process.execArgv, entryPoint(), 'sessions:work', sessionId], {
          cwd: where.root,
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
        spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => {});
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
      const target = process.platform === 'win32' ? pid : -pid;
      try {
        process.kill(target, 0);
        return true;
      } catch (error) {
        // EPERM: it exists but belongs to someone else.
        return (error as NodeJS.ErrnoException).code === 'EPERM';
      }
    },
  };
}

/** Every other process in this process's group, which a detached worker leads. */
function othersInGroup(): number[] {
  const listing = spawnSync('ps', ['-A', '-o', 'pid=,pgid='], { encoding: 'utf8' });
  if (listing.status !== 0) return [];
  return listing.stdout.split('\n')
    .map(line => line.trim().split(/\s+/).map(Number))
    .filter(([pid, group]) => group === process.pid && pid !== process.pid && pid !== listing.pid)
    .map(([pid]) => pid);
}

/**
 * Called by the worker once its agent has returned, so a turn ends only when
 * the agent and anything it started have exited. Whatever is left is asked
 * to stop, then forced. True when nothing is left.
 */
export async function settleOwnGroup(options: { graceMs?: number; pollMs?: number } = {}): Promise<boolean> {
  // On Windows the runner already ends the whole tree with taskkill /T.
  if (process.platform === 'win32') return true;
  const graceMs = options.graceMs ?? 5000;
  const pollMs = options.pollMs ?? 200;
  for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
    let left = othersInGroup();
    if (left.length === 0) return true;
    for (const pid of left) { try { process.kill(pid, signal); } catch { /* already gone */ } }
    for (let waited = 0; waited < graceMs && left.length > 0; waited += pollMs) {
      await new Promise(resolve => setTimeout(resolve, pollMs));
      left = othersInGroup();
    }
    if (left.length === 0) return true;
  }
  return false;
}
