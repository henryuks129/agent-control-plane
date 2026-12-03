// Starting, stopping and checking the background workers that run session
// turns, on a real computer. Tests use stand-ins for these.

import { spawn } from 'node:child_process';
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
    stopProcess(pid) {
      if (process.platform === 'win32') {
        // On Windows a process group cannot be signalled; end the whole tree.
        spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => {});
        return;
      }
      try {
        process.kill(-pid, 'SIGTERM');
      } catch {
        try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ }
      }
    },
    isAlive(pid) {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        // EPERM: it exists but belongs to someone else.
        return (error as NodeJS.ErrnoException).code === 'EPERM';
      }
    },
  };
}
