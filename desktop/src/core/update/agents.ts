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

/** The workers in a listing of "pid command" lines that run `exe`. */
export function parseWorkers(listing: string, exe: string): Worker[] {
  const out: Worker[] = [];
  for (const line of listing.split(/\r?\n/)) {
    const match = LINE.exec(line);
    if (!match) continue;
    const command = match[2].replace(/^"([^"]*)"/, '$1');
    if (!command.startsWith(exe)) continue;
    const session = SESSION.exec(command.slice(exe.length));
    if (session) out.push({ pid: Number(match[1]), sessionId: session[1] });
  }
  return out;
}

export type Run = (file: string, args: string[]) => Promise<string>;

/** This app's workers, or null when the process list cannot be read: then nothing is assumed. */
export async function listWorkers(platform: NodeJS.Platform, exe: string, run: Run): Promise<Worker[] | null> {
  try {
    const listing = platform === 'win32'
      ? await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Get-CimInstance Win32_Process -Filter "Name='${exe.split('\\').pop()!.replace(/'/g, "''")}'" | ForEach-Object { "$($_.ProcessId) $($_.CommandLine)" }`])
      : await run('ps', ['-axww', '-o', 'pid=,command=']);
    return parseWorkers(listing, exe);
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
  try { await deps.hold(true); } catch { return { state: 'unknown' }; }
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
