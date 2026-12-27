// What a restart for an update brings back: the project, the page, and the
// page's own saved state (drafts among it). The page's origin changes with
// the server's port, so its localStorage is carried over by hand.

import fs from 'node:fs';

export interface Restore { project: string; url: string; storage: Record<string, string> }

/** A file older than this is a leftover, not this restart's. */
const FRESH_MS = 10 * 60_000;

/** Run in the page: what to carry over. Only acp's own keys. */
export const SNAPSHOT_SCRIPT = `JSON.stringify({ url: location.pathname + location.search + location.hash, storage: Object.fromEntries(Object.keys(localStorage).filter(key => key.startsWith('acp-')).map(key => [key, localStorage.getItem(key)])) })`;

const own = (storage: Record<string, unknown>) => Object.fromEntries(Object.entries(storage).filter(([key, value]) => key.startsWith('acp-') && typeof value === 'string')) as Record<string, string>;
// A path on the app itself; never another origin ("//host") or a script URL.
const onApp = (url: unknown) => (typeof url === 'string' && url.startsWith('/') && !url.startsWith('//') && !url.startsWith('/\\') ? url : '/');

export function writeRestore(file: string, restore: Restore, now = Date.now()): void {
  fs.writeFileSync(file, JSON.stringify({ ...restore, at: now }), { mode: 0o600 });
}

/** The saved state, once: the file is removed as it is read. */
export function readRestore(file: string, now = Date.now()): Restore | null {
  let raw: string;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return null; }
  fs.rmSync(file, { force: true });
  try {
    const parsed = JSON.parse(raw) as { project?: unknown; url?: unknown; storage?: unknown; at?: unknown };
    if (typeof parsed.at !== 'number' || now - parsed.at > FRESH_MS || now < parsed.at - 60_000 || typeof parsed.project !== 'string') return null;
    return { project: parsed.project, url: onApp(parsed.url), storage: own(parsed.storage && typeof parsed.storage === 'object' ? parsed.storage as Record<string, unknown> : {}) };
  } catch { return null; }
}

/** Run in the new page: puts the saved values back, then opens the saved page. JSON keeps any value safe as code. */
export function restoreScript(storage: Record<string, string>, url: string): string {
  return `${Object.entries(own(storage)).map(([key, value]) => `localStorage.setItem(${JSON.stringify(key)}, ${JSON.stringify(value)});`).join('\n')}\nlocation.replace(${JSON.stringify(onApp(url))});`;
}
