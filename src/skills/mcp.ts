// How an MCP server from another agent's config is made safe to keep in ACP.
//
// Every value in `env` and `headers` is dropped, not only the ones that look
// secret: a key that matches no pattern is still a key, and a pattern list
// can never be complete. The names stay, so the person can see what to fill in
// again. Arguments and addresses are kept, because without them the server
// cannot start, but anything in them that looks like a secret is removed.

import { findSecrets } from '../memory/agents-file.js';

/** A server as the three agents describe it, after their formats are read. */
export interface RawServer {
  command?: string;
  args?: string[];
  env?: Record<string, unknown>;
  url?: string;
  headers?: Record<string, unknown>;
  /** Codex: the name of the variable that holds the bearer token. */
  tokenEnv?: string;
  /** Names of variables the agent passes through from its own environment. */
  envNames?: string[];
}

/** What ACP keeps in `.acp/mcp.json`. */
export interface CleanServer {
  from: string;
  transport: 'stdio' | 'http';
  command?: string;
  args?: string[];
  url?: string;
  /** Names only. The person sets the values in their own environment. */
  env?: string[];
  headers?: string[];
  tokenEnv?: string;
  /** Set when the server works on this computer only, with the reason. */
  local?: string;
}

const REMOVED = '<removed>';
// A flag whose next argument is a secret: `--token abc`, `-k abc`.
const SECRET_FLAG = /^-{1,2}(?:api[-_]?key|token|access[-_]?token|auth|password|passwd|secret|key|bearer)$/i;
// A name that holds a secret, in `--api-key=...` or `API_KEY=...`.
const SECRET_NAME = /(?:api[-_]?key|token|password|passwd|secret|auth|bearer|credential)/i;

// A flag whose next argument is an HTTP header: `--header "Authorization: Bearer abc"`.
const HEADER_FLAG = /^(?:-H|--header)$/;
// `Name: value`, the shape of a header given as an argument. The name takes
// every character HTTP allows in one (RFC 9110 token), dots included, so a
// name such as `X.Api.Key` is still read as a header.
const HEADER = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+)\s*:\s*(.+)$/;
// Header names whose value is a credential even when given on its own.
const SECRET_HEADER = /(?:auth|token|key|secret|cookie|session|password)/i;

// A path segment that reads as a random key rather than a word: long, and
// made of both letters and digits.
function looksLikeKey(segment: string): boolean {
  return findSecrets(segment).length > 0 || (segment.length >= 24 && /^[A-Za-z0-9_-]+$/.test(segment) && /\d/.test(segment) && /[A-Za-z]/.test(segment));
}

function cleanArgs(args: string[], removed: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = String(args[i]);
    const assigned = /^(-{0,2}[A-Za-z_][\w-]*)=(.+)$/.exec(arg);
    const header = HEADER.exec(arg);
    // Every header value goes, as with the headers of a remote server: a
    // name that matches no pattern can still carry a key.
    if (header && (HEADER_FLAG.test(String(args[i - 1] ?? '')) || SECRET_HEADER.test(header[1]))) {
      // The name is kept and shown in the report, so it is checked too.
      if (findSecrets(header[1]).length) {
        out.push(REMOVED);
        removed.push('a header whose name looks like a secret');
      } else {
        out.push(`${header[1]}: ${REMOVED}`);
        removed.push(`value of header ${header[1]}`);
      }
    } else if (HEADER_FLAG.test(String(args[i - 1] ?? ''))) {
      // A header that cannot be read as `Name: value` is still a header.
      out.push(REMOVED);
      removed.push('a header argument that could not be read');
    } else if (/^https?:\/\//i.test(arg)) {
      const before = removed.length;
      const url = cleanUrl(arg, removed);
      out.push(removed.length === before ? arg : url);
    } else if (assigned && SECRET_NAME.test(assigned[1])) {
      out.push(`${assigned[1]}=${REMOVED}`);
      removed.push(`argument ${assigned[1]}`);
    } else if (findSecrets(arg).length || /^Bearer\s/i.test(arg)) {
      out.push(REMOVED);
      removed.push(`argument ${i + 1}`);
    } else {
      out.push(arg);
      if (SECRET_FLAG.test(arg) && i + 1 < args.length) {
        out.push(REMOVED);
        removed.push(`argument after ${arg}`);
        i++;
      }
    }
  }
  return out;
}

// A segment the URL parser accepts can still hold an escape that is not
// valid UTF-8; it is then judged as written rather than losing the address.
function decoded(segment: string): string {
  // Valid ASCII escapes are decoded and only the rest dropped, so neither a
  // broken escape nor a dropped character can hide a key from looksLikeKey.
  try { return decodeURIComponent(segment); } catch {
    return segment.replace(/%([0-9A-Fa-f]{2})|%[0-9A-Fa-f]{0,2}/g, (_match: string, hex: string | undefined) => {
      const code = hex === undefined ? NaN : parseInt(hex, 16);
      return code < 0x80 ? String.fromCharCode(code) : '';
    });
  }
}

function cleanUrl(url: string, removed: string[]): string {
  // The address as written first: the parser resolves "..", which can drop
  // the part holding a key, and lower-cases the host, which hides one. The
  // query, fragment and user name are removed below in any case, so a key
  // there does not cost the rest of the address.
  const written = url.replace(/[?#][\s\S]*$/, '').replace(/^([a-z][\w+.-]*:\/\/)[^/\\@]*@/i, '$1');
  if (findSecrets(written).length || findSecrets(decoded(written)).length) {
    removed.push('the address, which looks like it holds a secret');
    return REMOVED;
  }
  // A key-shaped part the parser would drop must still count as removed,
  // so the caller keeps the cleaned address, not the one as written.
  // The parser reads \\ as / in web addresses, so both end a part here too.
  const writtenPath = written.replace(/^[a-z][\w+.-]*:\/\/[^/\\]*/i, '');
  const droppedKey = writtenPath.split(/[/\\]/).some(segment => looksLikeKey(decoded(segment)));
  try {
    const parsed = new URL(url);
    if (parsed.username || parsed.password) removed.push('user name and password in the address');
    if (parsed.search) removed.push('query string in the address');
    if (parsed.hash) removed.push('fragment of the address');
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    // The whole path first: a key can run across path parts (token=abc/def),
    // and removing one part would hide the marker that shows the rest is a key.
    if (findSecrets(decoded(parsed.pathname)).length) {
      removed.push('the address path, which looks like it holds a secret');
      parsed.pathname = `/${REMOVED}`;
    } else {
      const segments = parsed.pathname.split('/');
      if (droppedKey || segments.some(segment => looksLikeKey(decoded(segment)))) {
        removed.push('what looks like a key in the address path');
        parsed.pathname = segments.map(segment => (looksLikeKey(decoded(segment)) ? REMOVED : segment)).join('/');
      }
    }
    const cleaned = parsed.toString();
    // Anything left that still looks like a key, the host name included,
    // takes the whole address with it.
    if (findSecrets(decoded(cleaned)).length) {
      removed.push('the address, which looks like it holds a secret');
      return REMOVED;
    }
    return cleaned;
  } catch {
    // Not an address ACP can read, so nothing in it can be trusted to keep.
    removed.push('address (could not be read)');
    return REMOVED;
  }
}

export function cleanServer(raw: RawServer, from = ''): { server: CleanServer; removed: string[] } {
  const removed: string[] = [];
  const server: CleanServer = { from, transport: raw.url ? 'http' : 'stdio' };
  if (raw.command) server.command = raw.command;
  if (raw.args?.length) server.args = cleanArgs(raw.args, removed);
  if (raw.url) server.url = cleanUrl(raw.url, removed);
  const env = [...Object.keys(raw.env ?? {}), ...(raw.envNames ?? [])];
  if (env.length) {
    server.env = [...new Set(env)];
    for (const name of Object.keys(raw.env ?? {})) removed.push(`value of ${name}`);
  }
  const headers = Object.keys(raw.headers ?? {});
  if (headers.length) {
    server.headers = headers;
    removed.push(`values of headers ${headers.join(', ')}`);
  }
  if (raw.tokenEnv) server.tokenEnv = raw.tokenEnv;
  return { server, removed };
}

/**
 * A server cleaned for import, with a last check on exactly what will be
 * written, in case a secret sits somewhere the cleaning does not look. Either
 * the server and what the person should know, or the reason it was refused.
 */
export function serverForImport(raw: RawServer, from: string, label: string): { server?: CleanServer; refused?: string; notes: string[] } {
  const { server, removed } = cleanServer(raw, from);
  const kinds = findSecrets(JSON.stringify(server));
  if (kinds.length) return { refused: `still looks like it contains a secret (${kinds.join(', ')}) after cleaning. Not imported.`, notes: [] };
  const notes: string[] = [];
  const needs = [...(server.env ?? []), ...(server.tokenEnv ? [server.tokenEnv] : [])];
  if (removed.length) notes.push(`${label}: removed ${removed.join('; ')}.`);
  if (needs.length || server.headers?.length) notes.push(`${label}: set ${[...needs, ...(server.headers ?? []).map(header => `header ${header}`)].join(', ')} again where the agent that runs it can read them.`);
  return { server, notes };
}
