// Browser sessions are HttpOnly cookies: no credential is pasted or exposed to JS.
// Pin this tab to its original server, even when another tab replaces the cookie.
let instance: string | undefined;
export const accessHeaders = (): Record<string, string> => instance ? {'x-acp-instance-id':instance} : {};
let connecting: Promise<boolean> | undefined;
let redirecting = false;

async function connect(): Promise<boolean> {
  const response = await fetch('/api/access', {
    method: 'POST', headers: {...accessHeaders(), 'content-type':'application/json'},
    body: '{}', credentials: 'same-origin', cache: 'no-store',
  });
  if (response.status === 401 || response.status === 403) {
    redirecting = true;
    location.replace('/preview/');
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
  // Clear old launch links without retaining their credential in browser history.
  if (new URLSearchParams(location.hash.slice(1)).has('acp-token')) {
    history.replaceState(null, '', location.pathname + location.search);
  }
  try {
    if (await ensureAccess()) return true;
  } catch { /* Keep the error useful when the server is temporarily unavailable. */ }
  if (redirecting) return false;
  const note = document.createElement('p');
  note.setAttribute('role', 'alert');
  note.textContent = 'ACP could not connect. Check that ACP is running, then reload this page.';
  document.getElementById('root')!.replaceChildren(note);
  return false;
}
