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
// A path on the app itself. Read as a browser reads it (which drops tabs
// and line breaks, and treats a backslash as a slash), it must stay on the
// same origin; what is kept is that reading, never the text as written.
const onApp = (url: unknown): string => {
  if (typeof url !== 'string' || !url.startsWith('/')) return '/';
  try {
    const base = 'http://app.invalid';
    const read = new URL(url, base);
    return read.origin === base ? `${read.pathname}${read.search}${read.hash}` : '/';
  } catch { return '/'; }
};

export function writeRestore(file: string, restore: Restore, now = Date.now()): void {
  fs.writeFileSync(file, JSON.stringify({ ...restore, at: now }), { mode: 0o600 });
}

/**
 * The saved state. The file stays until the new page has taken it
 * (finishRestore), so a start that fails before then can try again; a file
 * that is too old to be this restart's, or unreadable, is removed here.
 */
export function readRestore(file: string, now = Date.now()): Restore | null {
  let raw: string;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return null; }
  try {
    const parsed = JSON.parse(raw) as { project?: unknown; url?: unknown; storage?: unknown; at?: unknown };
    if (typeof parsed.at !== 'number' || now - parsed.at > FRESH_MS || now < parsed.at - 60_000 || typeof parsed.project !== 'string') { finishRestore(file); return null; }
    return { project: parsed.project, url: onApp(parsed.url), storage: own(parsed.storage && typeof parsed.storage === 'object' ? parsed.storage as Record<string, unknown> : {}) };
  } catch { finishRestore(file); return null; }
}

/** The new page has taken the saved state (or it can never be used): it is not brought back again. */
export function finishRestore(file: string): void {
  fs.rmSync(file, { force: true });
}

/**
 * Run in the new page: puts the saved values back, then opens the saved
 * page, and answers true once the values are in. A value the storage refuses
 * (full, say) is lost on its own; the page still opens. The page moves on
 * after the answer, so the answer is not lost with the old page. JSON keeps
 * any value safe as code.
 */
export function restoreScript(storage: Record<string, string>, url: string): string {
  const puts = Object.entries(own(storage)).map(([key, value]) => `try { localStorage.setItem(${JSON.stringify(key)}, ${JSON.stringify(value)}); } catch {}`);
  return `${puts.join('\n')}\nsetTimeout(() => location.replace(${JSON.stringify(onApp(url))}), 0);\ntrue`;
}
