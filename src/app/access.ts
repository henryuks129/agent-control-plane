// Browsers run by this computer's user connect automatically. Where that
// cannot be shown (another account, Windows for now, a container), only a
// single-use code from the token holder (`acp open`) opens a session. Remote
// visitors never gain the owner's workspace merely by loading a page through
// a reverse proxy.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type http from 'node:http';
import { connectionOwner, type Connection, type Owner } from './owner.js';

const grants = new WeakMap<http.IncomingMessage, () => boolean>();
export function stillAuthorized(request: http.IncomingMessage): boolean {
  return grants.get(request)?.() ?? true;
}

const codeLifetime = 120;
const wrongCodesAllowed = 5;
const loopbackPeers = ['127.0.0.1', '::1', '::ffff:127.0.0.1'];

export interface AccessOptions {
  /** Bound to a loopback address on this computer: the owner check may run. */
  local?: boolean;
  /** Not a public address: `acp open` codes may open a session. */
  codes?: boolean;
  /** What a refused browser is told to run, for example inside Docker. */
  openCommand?: string;
  owner?: (connection: Connection) => Promise<Owner>;
  now?: () => number;
}

export function accessGate(token: string, options: AccessOptions = {}) {
  const instance = randomBytes(16).toString('hex');
  const expected = Buffer.from(token);
  const cookieName = `acp-browser-${randomBytes(8).toString('hex')}`;
  const sessions = new Map<string, number>();
  const now = options.now ?? Date.now;
  const lifetime = 8 * 60 * 60;
  const codes = new Map<string, number>();
  let wrongCodes = 0;
  const findOwner = options.owner ?? (connection => connectionOwner(connection));
  function authorized(request: http.IncomingMessage): boolean {
    if (request.headers.authorization !== undefined) {
      const supplied = /^Bearer\s+(\S+)$/i.exec(request.headers.authorization)?.[1];
      const value = Buffer.from(supplied ?? '');
      return !!supplied && value.length === expected.length && timingSafeEqual(value, expected);
    }
    const values = (request.headers.cookie ?? '').split(';').map(part => part.trim()).filter(part => part.startsWith(cookieName + '='));
    // Another port can shadow a cookie at a narrower path. Only grants
    // minted by this process count, independent of the browser's ordering.
    return values.some(value => {
      const key = value.slice(cookieName.length + 1);
      const expires = sessions.get(key);
      if (expires === undefined) return false;
      if (expires <= now()) { sessions.delete(key); return false; }
      return true;
    });
  }
  /** A page of this server asking for a session: the only request that can open one. */
  function browserRequest(request: http.IncomingMessage, url: URL): boolean {
    if (request.method !== 'POST' || request.headers.authorization !== undefined) return false;
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return false;
    if (Object.keys(request.headers).some(name => name === 'forwarded' || name === 'x-real-ip' || name.startsWith('x-forwarded-'))) return false;
    if (request.headers['sec-fetch-site'] && request.headers['sec-fetch-site'] !== 'same-origin') return false;
    const scheme = 'encrypted' in request.socket && request.socket.encrypted ? 'https:' : 'http:';
    return request.headers.origin === `${scheme}//${request.headers.host}`;
  }
  async function ownerOf(request: http.IncomingMessage): Promise<Owner> {
    const socket = request.socket;
    if (!options.local || !loopbackPeers.includes(socket.remoteAddress ?? '')) return 'unknown';
    try {
      return await findOwner({clientAddress:socket.remoteAddress!, clientPort:socket.remotePort!, serverAddress:socket.localAddress!, serverPort:socket.localPort!});
    } catch { return 'unknown'; }
  }
  /** One use each. Every outstanding code is compared, so timing shows nothing. */
  function redeem(supplied: string): boolean {
    for (const [code, expires] of codes) if (expires <= now()) codes.delete(code);
    const given = Buffer.from(supplied);
    let found: string | undefined;
    for (const code of codes.keys()) {
      const wanted = Buffer.from(code);
      if (wanted.length === given.length && timingSafeEqual(wanted, given)) found = code;
    }
    if (found) { codes.delete(found); wrongCodes = 0; return true; }
    // Too many wrong guesses spend every code: the holder runs `acp open` again.
    if (++wrongCodes >= wrongCodesAllowed) { codes.clear(); wrongCodes = 0; }
    return false;
  }
  function mint(seconds = codeLifetime): string {
    for (const [code, expires] of codes) if (expires <= now()) codes.delete(code);
    if (codes.size >= 4) codes.delete(codes.keys().next().value!);
    const code = randomBytes(24).toString('base64url');
    codes.set(code, now() + seconds * 1000);
    return code;
  }
  const bearer = (request: http.IncomingMessage) => request.headers.authorization !== undefined && authorized(request);
  const refuse = (response: http.ServerResponse, open?: string) => {
    response.writeHead(401, { 'content-type': 'application/json', 'www-authenticate': 'Bearer' });
    response.end(JSON.stringify(open
      ? {error:`To open this workspace, run \`${open}\` on the computer running acp.`, open}
      : {error:'This workspace is private. Open ACP on the computer running your agents, or explore the preview.'}));
    return true;
  };
  const gate = async (request: http.IncomingMessage, response: http.ServerResponse, url: URL): Promise<boolean> => {
    if (!url.pathname.startsWith('/api/')) return false;
    response.setHeader('cache-control', 'no-store');
    const requested = request.headers['x-acp-instance-id'];
    if (request.headers.authorization === undefined && requested !== undefined && requested !== instance) {
      response.writeHead(409, {'content-type':'application/json'});
      response.end(JSON.stringify({error:'Workspace changed. Reload ACP before continuing.'}));
      return true;
    }
    if (url.pathname === '/api/access/code') {
      if (!options.codes) return response.writeHead(404, {'content-type':'application/json'}), response.end(JSON.stringify({error:'Not found'})), true;
      if (request.method !== 'POST' || !bearer(request)) return refuse(response);
      response.writeHead(200, {'content-type':'application/json'});
      response.end(JSON.stringify({code:mint(), expiresIn:codeLifetime}));
      return true;
    }
    let allowed = authorized(request);
    const browser = url.pathname === '/api/access' && browserRequest(request, url);
    if (!allowed && browser) {
      const owner = await ownerOf(request);
      // A definite other user is refused, code or not; a code counts only where the owner cannot be shown.
      if (owner === 'other') return refuse(response);
      const code = request.headers['x-acp-open-code'];
      if (owner === 'unknown' && !(options.codes && typeof code === 'string' && redeem(code))) return refuse(response, options.codes ? options.openCommand ?? 'acp open' : undefined);
      // The connection the check was about has gone: its address may now be someone else's.
      if (request.socket.destroyed) return refuse(response);
      for (const [key, expires] of sessions) if (expires <= now()) sessions.delete(key);
      // Bound memory even if a local caller repeatedly opens fresh sessions.
      if (sessions.size >= 128) sessions.delete(sessions.keys().next().value!);
      const key = randomBytes(32).toString('base64url');
      sessions.set(key, now() + lifetime * 1000);
      const secure = 'encrypted' in request.socket && request.socket.encrypted ? '; Secure' : '';
      response.setHeader('set-cookie', `${cookieName}=${key}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${lifetime}${secure}`);
      allowed = true;
    }
    if (!allowed) return refuse(response);
    if (request.headers.authorization === undefined) {
      // A cookie can reach unrelated services on other ports. Require the
      // independent in-memory binding for every data request, including reads.
      if (url.pathname !== '/api/access' && requested === undefined) {
        response.writeHead(409, {'content-type':'application/json'});
        response.end(JSON.stringify({error:'Workspace changed. Reload ACP before continuing.'}));
        return true;
      }
      grants.set(request, () => authorized(request));
    }
    if (url.pathname === '/api/access') {
      // The desktop app adds its token in its own main process, unseen by the page; its tab is pinned too.
    if (browser || request.headers.authorization !== undefined) response.setHeader('x-acp-instance-id', instance);
      response.writeHead(200, {'content-type':'application/json'});
      response.end(JSON.stringify({authorized:true}));
      return true;
    }
    return false;
  };
  /** A link acp prints itself where it cannot see whose browser connects: one click, once. */
  const link = (seconds: number) => options.codes ? mint(seconds) : undefined;
  return Object.assign(gate, {authorized, link});
}
