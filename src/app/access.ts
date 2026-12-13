// Browsers on this computer connect automatically. Remote visitors never gain
// the owner's workspace merely by loading a page through a reverse proxy.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type http from 'node:http';

const grants = new WeakMap<http.IncomingMessage, () => boolean>();
export function stillAuthorized(request: http.IncomingMessage): boolean {
  return grants.get(request)?.() ?? true;
}

export function accessGate(token: string, options: {local?: boolean; now?: () => number} = {}) {
  const instance = randomBytes(16).toString('hex');
  const expected = Buffer.from(token);
  const cookieName = `acp-browser-${randomBytes(8).toString('hex')}`;
  const sessions = new Map<string, number>();
  const now = options.now ?? Date.now;
  const lifetime = 8 * 60 * 60;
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
  function localBrowser(request: http.IncomingMessage, url: URL): boolean {
    if (!options.local || request.method !== 'POST' || request.headers.authorization !== undefined) return false;
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress ?? '')) return false;
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return false;
    if (Object.keys(request.headers).some(name => name === 'forwarded' || name === 'x-real-ip' || name.startsWith('x-forwarded-'))) return false;
    if (request.headers['sec-fetch-site'] && request.headers['sec-fetch-site'] !== 'same-origin') return false;
    const scheme = 'encrypted' in request.socket && request.socket.encrypted ? 'https:' : 'http:';
    return request.headers.origin === `${scheme}//${request.headers.host}`;
  }
  const gate = (request: http.IncomingMessage, response: http.ServerResponse, url: URL): boolean => {
    if (!url.pathname.startsWith('/api/')) return false;
    response.setHeader('cache-control', 'no-store');
    const requested = request.headers['x-acp-instance-id'];
    if (request.headers.authorization === undefined && requested !== undefined && requested !== instance) {
      response.writeHead(409, {'content-type':'application/json'});
      response.end(JSON.stringify({error:'Workspace changed. Reload ACP before continuing.'}));
      return true;
    }
    let allowed = authorized(request);
    if (!allowed && url.pathname === '/api/access' && localBrowser(request, url)) {
      for (const [key, expires] of sessions) if (expires <= now()) sessions.delete(key);
      // Bound memory even if a local caller repeatedly opens fresh sessions.
      if (sessions.size >= 128) sessions.delete(sessions.keys().next().value!);
      const key = randomBytes(32).toString('base64url');
      sessions.set(key, now() + lifetime * 1000);
      const secure = 'encrypted' in request.socket && request.socket.encrypted ? '; Secure' : '';
      response.setHeader('set-cookie', `${cookieName}=${key}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${lifetime}${secure}`);
      allowed = true;
    }
    if (!allowed) {
      response.writeHead(401, { 'content-type': 'application/json', 'www-authenticate': 'Bearer' });
      response.end(JSON.stringify({error:'This workspace is private. Open ACP on the computer running your agents, or explore the preview.'}));
      return true;
    }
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
      if (localBrowser(request, url)) response.setHeader('x-acp-instance-id', instance);
      response.writeHead(200, {'content-type':'application/json'});
      response.end(JSON.stringify({authorized:true}));
      return true;
    }
    return false;
  };
  return Object.assign(gate, {authorized});
}
