// acp's local server: the web app (web/dist) and the APIs it and other
// local clients use. Every request passes the Host check and every write the
// same-origin JSON rule first (./guard.ts).
//
//   /api/app/*      the web app's API (src/app/api.ts)
//   /api/sessions/* sessions as JSON (src/sessions/api.ts)
//   /api/usage      stored plan readings; POST /api/usage/refresh asks agents
//   /healthz        for container health checks
//   anything else   the web app's page, so its own addresses work on reload

import fs from 'node:fs';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import type { Settings } from './config.js';
import { createAppApi } from '../app/api.js';
import { serveWeb } from '../app/static.js';
import { apiToken, createSessionsApi } from '../sessions/api.js';
import { accessGate } from '../app/access.js';
import { localBase } from './open.js';

import { realSessionDeps } from '../sessions/process.js';
import { watchQueues } from '../sessions/queue.js';
import { holdable, holdAllowed, STARTS_TURN } from './hold.js';
import { computerStart, SERVER_BUSY_MS } from '../sessions/service.js';
import { rpcSession } from '../usage/probes.js';
import { refreshUsage, usageReport } from '../usage/service.js';
import { allowedHostNames, hostRefusal, trustedOrigins, writeRefusal } from './guard.js';

// Long enough to find the line in a log, short enough that an old log is no key.
const startLinkSeconds = 15 * 60;

/** acp's version, from its package.json, whether it runs from the sources or the build. */
function version(): string {
  for (const up of ['../../package.json', '../../../package.json']) {
    try { return JSON.parse(fs.readFileSync(fileURLToPath(new URL(up, import.meta.url)), 'utf8')).version; } catch { /* try the next */ }
  }
  return 'unknown';
}

function json(response: http.ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

/** What `acp start` prints about opening a browser: a one-click link where
 * acp cannot see whose browser it is, a warning when no browser can open
 * the workspace at the address it listens on, or nothing. */
export function startHint(host: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv, publicAddress: boolean): 'link' | 'lan' | 'none' {
  if (publicAddress || env.ACP_DESKTOP_INSTANCE) return 'none';
  const loopback = ['127.0.0.1','::1','localhost'].includes(host);
  // A browser's Host must be a loopback name; a server bound only to a LAN address has none.
  if (!loopback && !['0.0.0.0','::',''].includes(host)) return 'lan';
  return env.ACP_OPEN_COMMAND?.trim() || !loopback || !['linux','darwin'].includes(platform) ? 'link' : 'none';
}

export function startUi(settings: Pick<Settings, 'dataDir' | 'worktreeDir'>, port: number, host = '127.0.0.1', env: NodeJS.ProcessEnv = process.env) {
  const origins=trustedOrigins(env);
  const token = apiToken(settings.dataDir, env);
  const localNames = ['127.0.0.1','::1','localhost'];
  const remoteNames = (env.ACP_ALLOWED_HOSTS ?? '').split(',').some(name => {
    if (!name.trim()) return false;
    try { return !localNames.includes(new URL(`http://${name.trim()}`).hostname.replace(/^\[|\]$/g,'')); }
    catch { return true; }
  });
  // A configured public endpoint is never a local onboarding channel, even
  // when its reverse proxy rewrites Host and omits forwarding headers.
  const publicAddress = !!env.ACP_PUBLIC_BASE_URL?.trim() || remoteNames;
  // A container binds 0.0.0.0 and cannot see who connects; its browsers use
  // a code from `acp open`. A public address gets neither route.
  const openCommand = env.ACP_OPEN_COMMAND?.trim() || 'acp open';
  const authorize = accessGate(token, {local:localNames.includes(host) && !publicAddress, codes:!publicAddress, openCommand});
  // For every way into the server, so none can start what was queued before it.
  let startedAt = 0;
  // Held by the desktop app while it installs an update (src/cli/hold.ts).
  const hold = holdable();
  const sessionDeps = (where: Parameters<typeof realSessionDeps>[0]) => hold.wrap({ ...realSessionDeps(where), restartedAt: () => Math.max(computerStart(), startedAt) });
  // Made on first use: most requests never touch sessions.
  let sessions:ReturnType<typeof createSessionsApi>|undefined;
  const sessionsApi:ReturnType<typeof createSessionsApi>=(request,response,url)=>{if(!url.pathname.startsWith('/api/sessions'))return Promise.resolve(false);if(!sessions){const where={root:process.cwd(),worktreeDir:settings.worktreeDir,dataDir:settings.dataDir};sessions=createSessionsApi(where,sessionDeps(where),{token,trusted:origins,authorized:authorize.authorized});}return sessions(request,response,url);};
  let app:ReturnType<typeof createAppApi>|undefined;
  const appApi:ReturnType<typeof createAppApi>=(request,response,url)=>{if(!url.pathname.startsWith('/api/app/'))return Promise.resolve(false);if(!app){const where={root:process.cwd(),worktreeDir:settings.worktreeDir,dataDir:settings.dataDir,version:version()};app=createAppApi(where,sessionDeps(where),origins);}return app(request,response,url);};

  const allowedHosts=allowedHostNames(env,host);
  const server = http.createServer(async (request, response) => {
    // Every answer names the desktop launch, so the app can refuse a page
    // from another program that took the port after this server exited.
    if (env.ACP_DESKTOP_INSTANCE) response.setHeader('x-acp-instance', env.ACP_DESKTOP_INSTANCE);
    // No connection is kept open for the desktop app. A request cut off when the server dies
    // is resent by the browser on a new connection, with its token and past the app's checks,
    // to whatever listens on the port by then; only a reused connection is resent.
    // Left open: a request that passed the app's checks in the moments before it heard of the
    // exit. Its token opens nothing, because the app makes a new one for every server start
    // (first open, switch, Try Again) and this server keeps it in memory only. Its body, a
    // prompt say, can still reach the newcomer.
    if (env.ACP_DESKTOP_INSTANCE) response.setHeader('Connection', 'close');
    try {
      const wrongHost=hostRefusal(request.headers.host,allowedHosts);
      if (wrongHost) return json(response,403,{error:wrongHost});
      if (request.method==='POST') { const refusal=writeRefusal(request,origins); if (refusal) return json(response,refusal[0],{error:refusal[1]}); }
      const url = new URL(request.url ?? '/', `http://${request.headers.host}`);
      if (await authorize(request, response, url)) return;
      if (url.pathname === '/api/desktop/hold' && request.method === 'POST') {
        if (!holdAllowed(request.headers.authorization, token)) return json(response, 403, { error: 'Only the desktop app holds the server' });
        const body = await readJsonBody(request);
        if (typeof body?.on !== 'boolean') return json(response, 400, { error: 'Send {"on": true} or {"on": false}' });
        hold.set(body.on);
        return json(response, 200, { held: hold.held() });
      }
      // While held, a new turn is refused before the thread records it, so it does not end up waiting for the person.
      if (hold.held() && request.method === 'POST' && STARTS_TURN.test(url.pathname)) return json(response, 409, { error: 'acp is installing an update and starts again in a moment; send this again then' });
      if (await sessionsApi(request, response, url)) return;
      if (await appApi(request, response, url)) return;
      if (url.pathname === '/api/usage' && request.method === 'GET') return json(response, 200, usageReport({dataDir: settings.dataDir}));
      if (url.pathname === '/api/usage/refresh' && request.method === 'POST') { await refreshUsage({dataDir: settings.dataDir, lockWaitMs:0}, {rpc:rpcSession, now:()=>new Date()}); return json(response,200,usageReport({dataDir:settings.dataDir})); }
      if (url.pathname === '/healthz') return json(response, 200, { status: 'ok' });
      if (serveWeb(request, response, url)) return;
      return json(response, 404, { error: 'Not found' });
    } catch (error) {
      return json(response, 400, { error: error instanceof Error ? error.message : String(error) });
    }
  });
  server.listen(port, host, () => {
    console.log(`acp: http://${host}:${port}`);
    // Where browsers cannot be matched to this user (Windows for now, a
    // container), print a link that opens it with one click, used once. The
    // desktop app needs none: it adds its own token, unseen by the page.
    const hint = startHint(host, process.platform, env, publicAddress);
    const address = server.address();
    if (hint === 'link' && address && typeof address === 'object') {
      const code = authorize.link(startLinkSeconds);
      if (code) console.log(`acp: open ACP in your browser (this link works once, for ${startLinkSeconds / 60} minutes; for a new one run ${openCommand}): ${localBase(host, address.port)}/#acp-code=${code}`);
    }
    if (hint === 'lan') console.log(`acp: browsers open the workspace only at 127.0.0.1 or localhost. Listening on ${host} alone, it shows the sample. Set ACP_UI_HOST to 127.0.0.1, or to 0.0.0.0 to keep ${host} too.`);
    // Only once the port is ours: a second acp start that fails must not pause the first one's queues.
    startedAt = Date.now();
    const where = { root: process.cwd(), worktreeDir: settings.worktreeDir, dataDir: settings.dataDir, busyMs: SERVER_BUSY_MS };
    const stopWatching = watchQueues(where, sessionDeps(where), undefined, hold.held);
    // Stopped when the close is asked for, not when it ends: an open event stream
    // keeps the server up, and nothing queued may start while it shuts down.
    const close = server.close.bind(server);
    server.close = (done?: (error?: Error) => void) => { stopWatching(); return close(done); };
  });
  return server;
}

/** A small JSON body (the hold's), or null. */
async function readJsonBody(request: http.IncomingMessage): Promise<{ on?: unknown } | null> {
  let text = '';
  for await (const chunk of request) { text += chunk; if (text.length > 1024) return null; }
  try { return JSON.parse(text) as { on?: unknown }; } catch { return null; }
}
