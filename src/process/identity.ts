// A process number alone can name a different process later: once a process
// exits its number may be handed to a new one. A process is told apart by
// its number and when it started.

import { spawnSync } from 'node:child_process';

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
  // `lstart` is printed in the caller's language and time zone; both are
  // fixed so a start recorded by one process matches the same start read by
  // another with other settings.
  const listing = spawnSync('ps', ['-o', 'stat=,lstart=', '-p', String(pid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', TZ: 'UTC0' } });
  if (listing.error) return undefined;
  const text = listing.stdout.trim();
  // ps exits 1 with no output when no process has the number.
  if (!text) return listing.status === 1 || listing.status === 0 ? null : undefined;
  const [state, ...started] = text.split(/\s+/);
  return state.startsWith('Z') ? null : started.join(' ');
}

/** Whether the process recorded as `pid` started at `started` is still running; unknown counts as running. */
export function stillRunning(pid: number, started: string): boolean {
  const now = processStarted(pid);
  return now === undefined || now === started;
}
