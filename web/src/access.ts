// Browser sessions are HttpOnly cookies: no credential is pasted or exposed to JS.
// Pin this tab to its original server, even when another tab replaces the cookie.
let instance: string | undefined;
export const accessHeaders = (): Record<string, string> => instance ? {'x-acp-instance-id':instance} : {};
let connecting: Promise<boolean> | undefined;
let redirecting = false;
// A single-use code from `acp open`. Used for the first request only.
let openCode: string | undefined;

// One notice at a time: the event stream retries every second.
let notice: HTMLElement | undefined;

function say(text: string) {
  if (notice?.isConnected) { notice.textContent = text; return; }
  const note = document.createElement('p');
  notice = note;
  note.setAttribute('role', 'alert');
  note.textContent = text;
  const root = document.getElementById('root')!;
  // Once the app is showing (a session that could not be renewed), keep the
  // page and anything half-written in it: show the notice over it instead.
  if (root.childElementCount > 0) {
    note.style.cssText = 'position:fixed;inset:16px 16px auto;z-index:1000;margin:0;padding:12px 16px;border-radius:8px;background:#fff8e1;color:#3d2e00;box-shadow:0 2px 12px rgba(0,0,0,.2);font:14px system-ui';
    document.body.append(note);
  } else root.replaceChildren(note);
}

async function connect(): Promise<boolean> {
  const code = openCode;
  openCode = undefined;
  const response = await fetch('/api/access', {
    method: 'POST', headers: {...accessHeaders(), 'content-type':'application/json', ...(code ? {'x-acp-open-code':code} : {})},
    body: '{}', credentials: 'same-origin', cache: 'no-store',
  });
  if (response.status === 401 || response.status === 403) {
    redirecting = true;
    // acp could not show this browser is its user's: say what to run instead of showing the sample.
    const refusal = await response.json().catch(() => ({})) as {error?: string; open?: string};
    if (refusal.open) say(refusal.error ?? `To open this workspace, run \`${refusal.open}\` on the computer running acp.`);
    else location.replace('/preview/');
    return false;
  }
  const actual = response.headers.get('x-acp-instance-id');
  if (!response.ok || !actual || (instance && actual !== instance)) return false;
  instance = actual;
  notice?.remove();
  notice = undefined;
  return true;
}

function ensureAccess(): Promise<boolean> {
  connecting ??= connect().finally(() => {connecting = undefined;});
  return connecting;
}

/** A refused request has not run its handler. Renew once, then replay only a reusable body. */
export async function accessFetch(input: string, init?: RequestInit): Promise<Response> {
  const response = await fetch(input, init);
  if (response.ok && notice) { notice.remove(); notice = undefined; }
  if (response.status !== 401 || init?.signal?.aborted || (init?.body !== undefined && typeof init.body !== 'string')) return response;
  if (await ensureAccess()) {
    await response.body?.cancel();
    return fetch(input, init);
  }
  return response;
}

export async function requestAccess(): Promise<boolean> {
  // Take codes (and old launch links) out of the address before anything else,
  // so they stay out of history; the fragment never reached a server.
  const fragment = new URLSearchParams(location.hash.slice(1));
  if (fragment.has('acp-code') || fragment.has('acp-token')) {
    openCode = fragment.get('acp-code') ?? undefined;
    history.replaceState(null, '', location.pathname + location.search);
  }
  try {
    if (await ensureAccess()) return true;
  } catch { /* Keep the error useful when the server is temporarily unavailable. */ }
  if (redirecting) return false;
  say('ACP could not connect. Check that ACP is running, then reload this page.');
  return false;
}
