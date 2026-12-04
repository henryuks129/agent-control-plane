import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { Orchestrator } from '../agents/orchestrator.js';
import { GithubAuth } from '../auth/github.js';
import { UserCredentials } from '../auth/credentials.js';
import { refreshUsage, usageReport } from '../usage/service.js';
import { rpcSession } from '../usage/probes.js';
import { createSessionsApi } from '../sessions/api.js';
import { realSessionDeps } from '../sessions/process.js';
import { createAppApi } from '../app/api.js';
import { serveWeb } from '../app/static.js';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

/** acp's version, from its package.json, whether it runs from the sources or the build. */
function version(): string {
  for (const up of ['../../package.json', '../../../package.json']) {
    try { return JSON.parse(fs.readFileSync(fileURLToPath(new URL(up, import.meta.url)), 'utf8')).version; } catch { /* try the next */ }
  }
  return 'unknown';
}
import { allowedHostNames, hostRefusal, trustedOrigins, writeRefusal } from './guard.js';

function json(response: http.ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

function cookie(request:http.IncomingMessage,name:string) { return request.headers.cookie?.split(';').map(value=>value.trim()).find(value=>value.startsWith(`${name}=`))?.slice(name.length+1); }
async function requestJson(request:http.IncomingMessage) { const chunks:Buffer[]=[]; for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk)); try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown; } catch { throw new Error('Expected a JSON request body'); } }

export function startUi(acp: Orchestrator, port: number, host = '127.0.0.1', env: NodeJS.ProcessEnv = process.env) {
  const github=new GithubAuth(acp.store);
  const credentials=new UserCredentials(acp.store);
  const origins=trustedOrigins(env);
  // Made on first use: most requests never touch sessions.
  let sessions:ReturnType<typeof createSessionsApi>|undefined;
  const sessionsApi:ReturnType<typeof createSessionsApi>=(request,response,url)=>{if(!url.pathname.startsWith('/api/sessions'))return Promise.resolve(false);if(!sessions){const where={root:process.cwd(),worktreeDir:acp.config.worktreeDir,dataDir:acp.config.dataDir};sessions=createSessionsApi(where,realSessionDeps(where),origins);}return sessions(request,response,url);};
  let app:ReturnType<typeof createAppApi>|undefined;
  const appApi:ReturnType<typeof createAppApi>=(request,response,url)=>{if(!url.pathname.startsWith('/api/app/'))return Promise.resolve(false);if(!app){const where={root:process.cwd(),worktreeDir:acp.config.worktreeDir,dataDir:acp.config.dataDir,version:version()};app=createAppApi(where,realSessionDeps(where),origins);}return app(request,response,url);};
  const allowedHosts=allowedHostNames(env,host);
  const server = http.createServer(async (request, response) => {
    try {
      const wrongHost=hostRefusal(request.headers.host,allowedHosts);
      if (wrongHost) return json(response,403,{error:wrongHost});
      if (request.method==='POST') { const refusal=writeRefusal(request,origins); if (refusal) return json(response,refusal[0],{error:refusal[1]}); }
      const url = new URL(request.url ?? '/', `http://${request.headers.host}`);
      const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
      const taskId = parts[2];
      const patchId = parts[4];
      const action = parts[5];
      if (await sessionsApi(request, response, url)) return;
      if (await appApi(request, response, url)) return;

      if (url.pathname === '/auth/github/start' && request.method === 'GET') {
        const target=github.begin(url.searchParams.get('returnTo') ?? '/');
        response.writeHead(302,{location:target,'cache-control':'no-store'}); return response.end();
      }
      if (url.pathname === '/auth/github/callback' && request.method === 'GET') {
        const session=await github.complete(url.searchParams.get('code') ?? '',url.searchParams.get('state') ?? '');
        const secure=process.env.NODE_ENV==='production'?'; Secure':'';
        response.writeHead(302,{location:session.returnTo,'set-cookie':`acp_session=${session.id}; HttpOnly; SameSite=Lax; Path=/; Max-Age=28800${secure}`,'cache-control':'no-store'}); return response.end();
      }
      if (url.pathname === '/auth/logout' && request.method === 'POST') {
        github.logout(cookie(request,'acp_session')); response.writeHead(204,{'set-cookie':'acp_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0','cache-control':'no-store'}); return response.end();
      }
      if (url.pathname === '/api/me' && request.method === 'GET') { const sessionId=cookie(request,'acp_session'); return json(response,200,{...github.publicSession(sessionId),nvidiaConfigured:credentials.nvidiaConfigured(sessionId)}); }
      if (url.pathname === '/api/github/repos' && request.method === 'GET') return json(response,200,{repositories:await github.repositories(cookie(request,'acp_session'))});
      if (url.pathname === '/api/projects/github' && request.method === 'GET') { const sessionId=cookie(request,'acp_session'); if(!sessionId||!acp.store.userSession(sessionId)) throw new Error('Sign in with GitHub first'); return json(response,200,{projects:acp.store.githubProjects(sessionId)}); }
      if (url.pathname === '/api/projects/github' && request.method === 'POST') { const sessionId=cookie(request,'acp_session'); if(!sessionId||!acp.store.userSession(sessionId)) throw new Error('Sign in with GitHub first'); const body=await requestJson(request) as {id?:unknown;fullName?:unknown;htmlUrl?:unknown;defaultBranch?:unknown}; if([body.id,body.fullName,body.htmlUrl,body.defaultBranch].some(value=>typeof value!=='string')) throw new Error('Repository details are invalid'); acp.store.saveGithubProject({sessionId,repositoryId:body.id as string,fullName:body.fullName as string,htmlUrl:body.htmlUrl as string,defaultBranch:body.defaultBranch as string}); return json(response,201,{linked:true}); }
      if (url.pathname === '/api/libraries' && request.method === 'GET') { const sessionId=cookie(request,'acp_session'); if(!sessionId||!acp.store.userSession(sessionId)) throw new Error('Sign in with GitHub first'); return json(response,200,{libraries:acp.store.workspaceLibraries(sessionId)}); }
      if (url.pathname === '/api/libraries' && request.method === 'POST') { const sessionId=cookie(request,'acp_session'); if(!sessionId||!acp.store.userSession(sessionId)) throw new Error('Sign in with GitHub first'); const body=await requestJson(request) as {name?:unknown;kind?:unknown;sourceUrl?:unknown}; if(typeof body.name!=='string'||(body.kind!=='frontend'&&body.kind!=='design')||typeof body.sourceUrl!=='string') throw new Error('Library details are invalid'); let sourceUrl:URL; try { sourceUrl=new URL(body.sourceUrl); } catch { throw new Error('Library URL must be valid'); } if(!['https:','http:'].includes(sourceUrl.protocol)) throw new Error('Library URL must use HTTP or HTTPS'); acp.store.saveWorkspaceLibrary({id:randomUUID(),sessionId,name:body.name.trim(),kind:body.kind,sourceUrl:sourceUrl.toString()}); return json(response,201,{saved:true}); }
      if (url.pathname === '/api/credentials/nvidia' && request.method === 'POST') { const body=await requestJson(request) as {apiKey?:unknown}; if(typeof body.apiKey!=='string') throw new Error('apiKey must be a string'); credentials.saveNvidiaKey(cookie(request,'acp_session'),body.apiKey); return json(response,201,{connected:true}); }

      if (url.pathname === '/api/dashboard') {
        const tasks = acp.listTasks().map(task => ({ id: task.id, status: task.status, updatedAt: task.updated_at }));
        return json(response, 200, { tasks });
      }
      if (parts[0] === 'api' && parts[1] === 'tasks' && request.method === 'GET') {
        if (parts[3] === 'progress') return json(response, 200, acp.taskProgress(taskId));
        if (parts[3] === 'graph') return json(response, 200, acp.taskGraph(taskId));
        if (parts[3] === 'patches') return json(response, 200, acp.patches(taskId));
        if (parts[3] === 'history') return json(response, 200, acp.taskHistory(taskId));
        if (parts[3] === 'artifacts' && parts[4]) return json(response, 200, acp.artifactPreview(taskId, parts[4]));
      }
      if (parts[0] === 'api' && parts[1] === 'tasks' && parts[3] === 'patches' && request.method === 'POST') {
        if (action === 'validate') return json(response, 200, await acp.validatePatch(taskId, patchId));
        if (action === 'approve') return json(response, 200, acp.approvePatch(taskId, patchId));
        if (action === 'apply') return json(response, 200, await acp.applyPatch(taskId, patchId));
      }
      // Stored readings only, so a page can poll it; `?refresh=1` asks the agents first.
      if (url.pathname === '/api/usage' && request.method === 'GET') { if (url.searchParams.get('refresh') === '1') await refreshUsage({ dataDir: acp.config.dataDir }, { rpc: rpcSession, now: () => new Date() }); return json(response, 200, usageReport({ dataDir: acp.config.dataDir })); }
      if (url.pathname === '/healthz') return json(response, 200, { status: 'ok' });
      // Every other page path is the web app (web/dist), so its own routes work on reload.
      if (serveWeb(request, response, url)) return;
      return json(response, 404, { error: 'Not found' });
    } catch (error) {
      return json(response, 400, { error: error instanceof Error ? error.message : String(error) });
    }
  });
  server.listen(port, host, () => console.log(`ACP UI: http://${host}:${port}`));
  return server;
}
