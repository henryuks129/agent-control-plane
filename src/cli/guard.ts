// What every request to ACP's web server must pass before it is answered.
//
// ACP's server can start agents that edit code and can apply patches, and it
// has no sign-in of its own. Two kinds of web page could otherwise use it
// through the person's own browser:
//
//   - A page on another site that renames itself to this computer (DNS
//     rebinding): its name now points at 127.0.0.1, so the browser treats
//     ACP as the same site as the page and lets it read every answer. The
//     browser still sends the page's own name as the Host, so a request is
//     answered only when its Host is a name ACP knows.
//   - A page that posts a form to ACP, or calls fetch with mode "no-cors".
//     The browser sends those without asking first, but only as form data or
//     plain text. So every write takes JSON only, and a request whose Origin
//     names another site is refused.

import { isIP } from 'node:net';
import type http from 'node:http';

const ALWAYS = ['localhost', '127.0.0.1', '::1'];
// Listening on every address names no host to allow.
const ANY_ADDRESS = new Set(['0.0.0.0', '::', '']);

function hostnameOf(value: string): string | undefined {
  try {
    return new URL(`http://${value}`).hostname.replace(/^\[|\]$/g, '').toLowerCase();
  } catch {
    return undefined;
  }
}

/** The names ACP answers to: this computer, the bind address, and the addresses the operator configured. */
export function allowedHostNames(env: NodeJS.ProcessEnv, bindHost: string): Set<string> {
  const names = new Set(ALWAYS);
  if (!ANY_ADDRESS.has(bindHost)) names.add(bindHost.replace(/^\[|\]$/g, '').toLowerCase());
  for (const url of [env.ACP_PUBLIC_BASE_URL, env.GITHUB_OAUTH_CALLBACK_URL]) {
    if (!url?.trim()) continue;
    try { names.add(new URL(url.trim()).hostname.replace(/^\[|\]$/g, '').toLowerCase()); } catch { /* checked where it is used */ }
  }
  for (const name of (env.ACP_ALLOWED_HOSTS ?? '').split(',')) {
    const host = hostnameOf(name.trim());
    if (name.trim() && host) names.add(host);
  }
  return names;
}

/** Why a request sent to `host` is not answered, or nothing when it is. */
export function hostRefusal(host: string | undefined, allowed: Set<string>): string | undefined {
  if (!host) return 'This request did not say which address it was sent to.';
  const name = hostnameOf(host);
  if (!name) return 'This request named an address ACP cannot read.';
  // A rebinding page always sends a name. An address typed as numbers, such
  // as a Tailscale address, cannot have been renamed by anyone.
  if (isIP(name) || allowed.has(name)) return undefined;
  return `${name} is not an address ACP answers on. To use it, add it to ACP_ALLOWED_HOSTS.`;
}

/**
 * The public addresses ACP is served from. A proxy in front of ACP may send
 * its own upstream address as Host, so a page on the public address has an
 * Origin that matches no Host; these origins are trusted as they are.
 */
export function trustedOrigins(env: NodeJS.ProcessEnv): Set<string> {
  const origins = new Set<string>();
  for (const url of [env.ACP_PUBLIC_BASE_URL, env.GITHUB_OAUTH_CALLBACK_URL]) {
    if (!url?.trim()) continue;
    try { origins.add(new URL(url.trim()).origin); } catch { /* checked where it is used */ }
  }
  return origins;
}

/** Why a write is refused, as a status and a message, or nothing when it may go ahead. */
export function writeRefusal(request: http.IncomingMessage, trusted: Set<string> = new Set()): [number, string] | undefined {
  const type = String(request.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (type !== 'application/json') return [415, 'Send JSON, with content-type: application/json'];
  const origin = request.headers.origin;
  if (origin && origin !== `http://${request.headers.host}` && origin !== `https://${request.headers.host}` && !trusted.has(origin)) return [403, 'Changes can only be made from ACP itself'];
  return undefined;
}
