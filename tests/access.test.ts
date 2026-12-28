import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { accessGate } from '../src/app/access.js';

test('all API reads and writes need the instance token, including event streams', async () => {
  const token = 'test-instance-access-token';
  const gate = accessGate(token);
  const server = http.createServer(async (request, response) => {
    if (await gate(request, response, new URL(request.url ?? "/", "http://localhost"))) return;
    response.end('private content');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + (server.address() as {port:number}).port;
  try {
    for (const route of ['/api/app/projects', '/api/app/folders', '/api/sessions', '/api/usage', '/api/app/threads/a/events']) {
      assert.equal((await fetch(base + route)).status, 401, route);
      assert.equal((await fetch(base + route, { method: 'POST', headers: {authorization:'Bearer wrong'} })).status, 401, route);
      const allowed = await fetch(base + route, { headers: { authorization: 'Bearer ' + token } });
      assert.equal(allowed.status, 200, route);
      assert.equal(allowed.headers.get('cache-control'), 'no-store');
    }
    assert.equal((await fetch(base + '/api/access')).status, 401);
    assert.equal((await fetch(base + '/api/access', {headers:{authorization:'Bearer ' + token}})).status, 200);
    assert.equal((await fetch(base + '/')).status, 200, 'public app shell carries no project data');
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

test('the production server gates data routes before handlers run', async () => {
 const fs=await import('node:fs');const os=await import('node:os');const path=await import('node:path');const {startUi}=await import('../src/cli/ui.js');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'acp-production-access-'));
 const server=startUi({dataDir:dir,worktreeDir:path.join(dir,'worktrees')},0,'127.0.0.1',{ACP_API_TOKEN:'production-test-access-token',ACP_DESKTOP_INSTANCE:'synthetic-instance'});
 await new Promise<void>(resolve=>server.once('listening',resolve));const base='http://127.0.0.1:'+(server.address() as {port:number}).port;
 try {
 for(const route of ['/api/app/projects','/api/app/folders','/api/sessions','/api/usage','/api/app/threads/a/events'])assert.equal((await fetch(base+route)).status,401,route);
 assert.equal((await fetch(base+'/api/access',{headers:{authorization:'Bearer production-test-access-token'}})).status,200);
 const health=await fetch(base+'/healthz');assert.equal(health.status,200);assert.equal(health.headers.get('x-acp-instance'),'synthetic-instance');
 // Every answer names the instance, so the desktop app can refuse a page from anything else on the port.
 for(const route of ['/','/api/sessions'])assert.equal((await fetch(base+route)).headers.get('x-acp-instance'),'synthetic-instance',route);
 // No connection is kept open: a request cut off when the server dies is then not resent on a new connection,
 // with its token and outside the app's request checks, to whatever listens on the port next.
 const connection=await new Promise<string|undefined>((resolve,reject)=>http.get(base+'/healthz',{agent:new http.Agent({keepAlive:true})},response=>{response.resume();resolve(response.headers.connection);}).on('error',reject));
 assert.equal(connection,'close');
 } finally {server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));fs.rmSync(dir,{recursive:true,force:true});}
});
