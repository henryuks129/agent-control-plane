// Whether agents are working, for the update. An install waits until none
// is: the Windows installer ends every acp.exe of this user, agent workers
// included, and on macOS and Linux the files a worker still loads are
// replaced under it. Workers of every project count, so they are read from
// the system's process list (each runs the app's own binary with
// --acp-session-worker and its session id), not from one project's server.

import { WORKER_FLAG } from '../worker.js';

export interface Worker { pid: number; sessionId: string }

const LINE = /^\s*(\d+)\s+(.*)$/;
const SESSION = new RegExp(`${WORKER_FLAG.replace(/-/g, '\\-')}\\s+(s-[a-z0-9]{1,40})(?:\\s|$)`);

const escape = (text: string) => text.replace(/[\\^$.|?*+()[\]{}]/g, '\\$&');

/**
 * The workers in a listing of "pid command" lines that run `exe`. An
 * AppImage mounts afresh at each start, so with `appImageMounts` (the
 * folder its mounts are made in) a worker of an earlier start, running the
 * same binary name from another `.mount_` folder there, counts too.
 */
export function parseWorkers(listing: string, exe: string, options: { appImageMounts?: string } = {}): Worker[] {
  const name = exe.split(/[\\/]/).pop()!;
  const binary = options.appImageMounts
    ? new RegExp(`^(?:${escape(exe)}|${escape(options.appImageMounts.replace(/\/$/, ''))}/\\.mount_[^/]+/${escape(name)})(?=\\s|$)`)
    : new RegExp(`^${escape(exe)}(?=\\s|$)`);
  const out: Worker[] = [];
  for (const line of listing.split(/\r?\n/)) {
    const match = LINE.exec(line);
    if (!match) continue;
    const command = match[2].replace(/^"([^"]*)"/, '$1');
    const at = binary.exec(command);
    if (!at) continue;
    const session = SESSION.exec(command.slice(at[0].length));
    if (session) out.push({ pid: Number(match[1]), sessionId: session[1] });
  }
  return out;
}

export type Run = (file: string, args: string[]) => Promise<string>;

/** This app's workers, or null when the process list cannot be read: then nothing is assumed. */
export async function listWorkers(platform: NodeJS.Platform, exe: string, run: Run, options: { appImageMounts?: string } = {}): Promise<Worker[] | null> {
  try {
    const listing = platform === 'win32'
      ? await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Get-CimInstance Win32_Process -Filter "Name='${exe.split('\\').pop()!.replace(/'/g, "''")}'" | ForEach-Object { "$($_.ProcessId) $($_.CommandLine)" }`])
      : await run('ps', ['-axww', '-o', 'pid=,command=']);
    return parseWorkers(listing, exe, options);
  } catch {
    return null;
  }
}

export type Gate = { state: 'go' } | { state: 'busy'; workers: Worker[] } | { state: 'unknown' };

/**
 * Holds the server first, so no turn or queued message starts after the
 * check, then looks for workers. With none the hold stays on through the
 * restart; otherwise it is let go and the update waits. A hold that fails,
 * or a list that cannot be read, is waited on too.
 */
export async function installGate(deps: { hold(on: boolean): Promise<void>; list(): Promise<Worker[] | null> }): Promise<Gate> {
  // A hold whose answer was lost may still have reached the server: let go.
  try { await deps.hold(true); } catch { await deps.hold(false).catch(() => undefined); return { state: 'unknown' }; }
  const workers = await deps.list().catch(() => null);
  if (workers && workers.length === 0) return { state: 'go' };
  await deps.hold(false).catch(() => undefined);
  return workers ? { state: 'busy', workers } : { state: 'unknown' };
}

/** The working agents by name; those of other projects, which this server cannot name, are counted. */
export function busyWords(workers: Worker[], names: ReadonlyMap<string, string>): string {
  const named = workers.map(worker => names.get(worker.sessionId)).filter((name): name is string => Boolean(name));
  const others = workers.length - named.length;
  const rest = others ? `${others} ${others === 1 ? 'agent in another project' : 'agents in other projects'}` : '';
  if (!named.length) return rest;
  if (!rest) return named.join(', ');
  return `${named.join(', ')} and ${rest}`;
}

/**
 * Whether anything of a worker's process group still runs. The worker
 * leads its own group (src/sessions/process.ts), and the agent it started
 * lives on in that group after the worker itself has ended. Windows has no
 * groups; there the worker's tree is ended with taskkill /T, so the worker
 * alone is asked about.
 */
export function groupAlive(pid: number): boolean {
  try {
    process.kill(process.platform === 'win32' ? pid : -pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Ends a worker and everything it started, as acp's own stop does: its
 * group, asked politely, then forced after `graceMs`; on Windows its whole
 * tree. Waits until nothing of it is left; false if it could not be ended.
 */
export async function stopWorkerGroup(pid: number, options: { graceMs?: number; taskkill?: (pid: number) => void } = {}): Promise<boolean> {
  const grace = options.graceMs ?? 10_000;
  const until = async (ms: number) => { for (let waited = 0; groupAlive(pid); waited += 100) { if (waited >= ms) return false; await new Promise(resolve => setTimeout(resolve, 100)); } return true; };
  if (process.platform === 'win32') {
    (options.taskkill ?? (() => undefined))(pid);
    return until(grace);
  }
  try { process.kill(-pid, 'SIGTERM'); } catch { /* already gone */ }
  if (await until(grace)) return true;
  try { process.kill(-pid, 'SIGKILL'); } catch { /* already gone */ }
  return until(2_000);
}
