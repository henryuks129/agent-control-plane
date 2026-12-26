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

import { realSessionDeps } from '../sessions/process.js';
import { rpcSession } from '../usage/probes.js';
import { refreshUsage, usageReport } from '../usage/service.js';
import { allowedHostNames, hostRefusal, trustedOrigins, writeRefusal } from './guard.js';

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
  // Made on first use: most requests never touch sessions.
  let sessions:ReturnType<typeof createSessionsApi>|undefined;
  const sessionsApi:ReturnType<typeof createSessionsApi>=(request,response,url)=>{if(!url.pathname.startsWith('/api/sessions'))return Promise.resolve(false);if(!sessions){const where={root:process.cwd(),worktreeDir:settings.worktreeDir,dataDir:settings.dataDir};sessions=createSessionsApi(where,realSessionDeps(where),{token,trusted:origins,authorized:authorize.authorized});}return sessions(request,response,url);};
  let app:ReturnType<typeof createAppApi>|undefined;
  const appApi:ReturnType<typeof createAppApi>=(request,response,url)=>{if(!url.pathname.startsWith('/api/app/'))return Promise.resolve(false);if(!app){const where={root:process.cwd(),worktreeDir:settings.worktreeDir,dataDir:settings.dataDir,version:version()};app=createAppApi(where,realSessionDeps(where),origins);}return app(request,response,url);};

  const allowedHosts=allowedHostNames(env,host);
  const server = http.createServer(async (request, response) => {
    try {
      const wrongHost=hostRefusal(request.headers.host,allowedHosts);
      if (wrongHost) return json(response,403,{error:wrongHost});
      if (request.method==='POST') { const refusal=writeRefusal(request,origins); if (refusal) return json(response,refusal[0],{error:refusal[1]}); }
      const url = new URL(request.url ?? '/', `http://${request.headers.host}`);
      if (await authorize(request, response, url)) return;
      if (await sessionsApi(request, response, url)) return;
      if (await appApi(request, response, url)) return;
      if (url.pathname === '/api/usage' && request.method === 'GET') return json(response, 200, usageReport({dataDir: settings.dataDir}));
      if (url.pathname === '/api/usage/refresh' && request.method === 'POST') { await refreshUsage({dataDir: settings.dataDir, lockWaitMs:0}, {rpc:rpcSession, now:()=>new Date()}); return json(response,200,usageReport({dataDir:settings.dataDir})); }
      if (url.pathname === '/healthz') {
        if (env.ACP_DESKTOP_INSTANCE) response.setHeader('x-acp-instance', env.ACP_DESKTOP_INSTANCE);
        return json(response, 200, { status: 'ok' });
      }
      if (serveWeb(request, response, url)) return;
      return json(response, 404, { error: 'Not found' });
    } catch (error) {
      return json(response, 400, { error: error instanceof Error ? error.message : String(error) });
    }
  });
  server.listen(port, host, () => {
    console.log(`acp: http://${host}:${port}`);
    // Where browsers cannot be matched to this user, say how to open one.
    if (!publicAddress && (env.ACP_OPEN_COMMAND?.trim() || !['linux','darwin'].includes(process.platform) || !localNames.includes(host))) console.log(`acp: to open it in your browser, run: ${openCommand}`);
  });
  return server;
}
