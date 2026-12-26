// Browser sessions are HttpOnly cookies: no credential is pasted or exposed to JS.
// Pin this tab to its original server, even when another tab replaces the cookie.
let instance: string | undefined;
export const accessHeaders = (): Record<string, string> => instance ? {'x-acp-instance-id':instance} : {};
let connecting: Promise<boolean> | undefined;
let redirecting = false;
// A single-use code from `acp open`. Used for the first request only.
let openCode: string | undefined;

function say(text: string) {
  const note = document.createElement('p');
  note.setAttribute('role', 'alert');
  note.textContent = text;
  document.getElementById('root')!.replaceChildren(note);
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
  return true;
}

function ensureAccess(): Promise<boolean> {
  connecting ??= connect().finally(() => {connecting = undefined;});
  return connecting;
}

/** A refused request has not run its handler. Renew once, then replay only a reusable body. */
export async function accessFetch(input: string, init?: RequestInit): Promise<Response> {
  const response = await fetch(input, init);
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
