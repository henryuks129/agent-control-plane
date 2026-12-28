import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startUi } from '../src/cli/ui.js';
import { accessGate, stillAuthorized } from '../src/app/access.js';

const sameUser = async () => 'same' as const;

test('only a direct local browser can establish a session', async () => {
  const gate = (accessGate as any)('synthetic-browser-access-token', {local:true, owner:sameUser});
  const headers: Record<string,string> = {};
  const response = {setHeader:(key:string,value:string)=>{headers[key]=value;},writeHead:(status:number)=>{response.status=status;},end:()=>{},status:0};
  const request = {method:'POST',headers:{host:'127.0.0.1:4317',origin:'http://127.0.0.1:4317'},socket:{remoteAddress:'127.0.0.1'}};
  await gate(request,response,new URL('http://127.0.0.1:4317/api/access'));
  assert.equal(response.status,200);
  assert.match(headers['set-cookie'],/HttpOnly/);
});

test('browser sessions expire and non-local peers or public binds cannot open them', async () => {
  let now = 1000;
  const gate = accessGate('synthetic-browser-access-token', {local:true,owner:sameUser,now:()=>now});
  async function call(changes: Record<string,unknown> = {}, selected = gate) {
    const headers: Record<string,string> = {};
    const response = {setHeader:(key:string,value:string)=>{headers[key]=value;},writeHead:(status:number)=>{response.status=status;},end:()=>{},status:0};
    const request = {method:'POST',headers:{host:'localhost:4317',origin:'http://localhost:4317'},socket:{remoteAddress:'127.0.0.1'},...changes};
    await selected(request as any,response as any,new URL('http://localhost:4317/api/access'));
    return {headers,status:response.status,request};
  }
  const opened = await call();
  assert.equal(opened.status,200);
  const cookie = opened.headers['set-cookie'].split(';')[0];
  assert.equal((await call({method:'GET',headers:{host:'localhost:4317',cookie}})).status,200);
  const stream = (await call({method:'GET',headers:{host:'localhost:4317',cookie}})).request;
  assert.equal(stillAuthorized(stream as any),true);
  now += 28800 * 1000;
  assert.equal(stillAuthorized(stream as any),false);
  const fresh = (await call()).headers['set-cookie'].split(';')[0];
  const evicted = (await call({method:'GET',headers:{host:'localhost:4317',cookie:fresh}})).request;
  assert.equal(stillAuthorized(evicted as any),true);
  for (let i=0; i<128; i++) await call();
  assert.equal(stillAuthorized(evicted as any),false);
  assert.equal((await call({method:'GET',headers:{host:'localhost:4317',cookie}})).status,401);
  assert.equal((await call({socket:{remoteAddress:'192.0.2.2'}})).status,401);
  assert.equal((await call({},accessGate('synthetic-browser-access-token',{local:false,owner:sameUser}))).status,401);
  const denied = await call({headers:{host:'localhost:4317',origin:'http://outside.example'}});
  assert.equal(denied.status,401);
  assert.equal(denied.headers['cache-control'],'no-store');
});

// Windows browsers are not matched to their user yet; there they open with
// the single-use link acp prints. Elsewhere the owner check lets them in.
async function opening(base: string): Promise<Record<string,string>> {
  if (['linux','darwin'].includes(process.platform)) return {};
  const minted = await fetch(base+'/api/access/code',{method:'POST',headers:{authorization:'Bearer synthetic-browser-access-token','content-type':'application/json'},body:'{}'});
  return {'x-acp-open-code':(await minted.json() as {code: string}).code};
}

async function instance(work: (base: string) => Promise<void>, env: NodeJS.ProcessEnv = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-browser-access-'));
  const server = startUi({dataDir:dir,worktreeDir:path.join(dir,'worktrees')}, 0, '127.0.0.1', {ACP_API_TOKEN:'synthetic-browser-access-token', ...env});
  await new Promise<void>(resolve => server.once('listening', resolve));
  try { await work(`http://127.0.0.1:${(server.address() as {port:number}).port}`); }
  finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); fs.rmSync(dir,{recursive:true,force:true}); }
}

test('local browser opens automatically with a bounded HttpOnly session and no pasted token', async () => instance(async base => {
  const stale = await fetch(base+'/api/access',{method:'POST',headers:{origin:base,'content-type':'application/json','x-acp-instance-id':'obsolete'},body:'{}'});
  assert.equal(stale.status,409);
  assert.equal(stale.headers.get('set-cookie'),null);
  const opened = await fetch(base+'/api/access', {method:'POST',headers:{origin:base,'content-type':'application/json',...await opening(base)},body:'{}'});
  assert.equal(opened.status, 200);
  const cookie = opened.headers.get('set-cookie');
  assert.ok(cookie);
  assert.match(cookie, /HttpOnly/i);
  assert.match(cookie, /SameSite=Strict/i);
  assert.match(cookie, /Max-Age=28800/i);
  assert.doesNotMatch(cookie, /synthetic-browser-access-token/);
  const instance = opened.headers.get('x-acp-instance-id');
  assert.ok(instance);
  const write = (id:string) => fetch(base+'/api/app/unknown',{method:'POST',headers:{cookie:cookie.split(';')[0],origin:base,'content-type':'application/json','x-acp-instance-id':id},body:'{}'});
  assert.equal((await write('previous-instance')).status,409);
  assert.notEqual((await write(instance)).status,409);
  const copied = {cookie:cookie.split(';')[0]};
  assert.equal((await fetch(base+'/api/usage',{headers:copied})).status,409);
  assert.equal((await fetch(base+'/api/access',{headers:copied})).headers.get('x-acp-instance-id'),null);
  const shadow = copied.cookie.split('=')[0]+'=unrelated';
  const duplicate = {...copied,cookie:shadow+'; '+copied.cookie,'x-acp-instance-id':instance};
  assert.equal((await fetch(base+'/api/usage',{headers:duplicate})).status,200);
  assert.equal((await fetch(base+'/api/usage',{headers:{...duplicate,cookie:shadow+'; '+shadow}})).status,401);
  const headers = {...copied,'x-acp-instance-id':instance};
  assert.equal((await fetch(base+'/api/access',{headers})).status,200);
  assert.equal((await fetch(base+'/api/usage',{headers})).status,200);
  assert.equal((await fetch(base+'/api/sessions',{headers})).status,200);
  assert.equal((await fetch(base+'/api/sessions')).status,401);
  assert.equal((await fetch(base+'/api/usage',{headers:{cookie:'acp-browser=wrong'}})).status,401);
}));

test('remote and forwarded requests cannot bootstrap access to the owner workspace', async () => instance(async base => {
  const variants: Array<Record<string,string>> = [
    {origin:'https://outside.example'},
    {origin:base, forwarded:'for=192.0.2.1'},
    {origin:base, 'x-forwarded-for':'192.0.2.1'},
    {origin:base, 'x-forwarded-host':'outside.example'},
    {origin:base, 'x-forwarded-proto':'https'},
    {origin:base, 'sec-fetch-site':'cross-site'},
    {origin:'http://192.0.2.1',host:'192.0.2.1'},
    {origin:base,authorization:'Bearer wrong'},
    {},
  ];
  for (const extra of variants) {
    const response = await fetch(base+'/api/access',{method:'POST',headers:{'content-type':'application/json',...extra},body:'{}'});
    assert.ok(response.status===401 || response.status===403, JSON.stringify(extra));
    assert.equal(response.headers.get('set-cookie'),null);
  }
  assert.equal((await fetch(base+'/api/access',{headers:{authorization:'Bearer synthetic-browser-access-token'}})).status,200);
}));

test('configured remote instances do not bootstrap through a header-stripping loopback proxy', async () => {
  for (const env of [{ACP_PUBLIC_BASE_URL:'https://workspace.example'},{ACP_ALLOWED_HOSTS:'localhost,workspace.example'}]) {
    await instance(async base => {
      const response = await fetch(base+'/api/access',{method:'POST',headers:{origin:base,'content-type':'application/json'},body:'{}'});
      assert.equal(response.status,401);
      assert.equal(response.headers.get('set-cookie'),null);
      assert.equal(response.headers.get('cache-control'),'no-store');
    },env);
  }
});

test('look-alike local requests cannot open a session or use one without this tab', async () => instance(async base => {
  const port = new URL(base).port;
  const refused: Array<{method?: string; headers: Record<string,string>}> = [
    // A site whose name now points at this computer (DNS rebinding).
    {headers:{host:`rebound.example:${port}`, origin:`http://rebound.example:${port}`}},
    // A sandboxed frame or a page opened from a file sends Origin: null.
    {headers:{origin:'null'}},
    // Only a POST from the page itself opens a session.
    {method:'GET', headers:{origin:base}},
  ];
  for (const {method, headers} of refused) {
    const response = await fetch(base+'/api/access',{method:method ?? 'POST',headers:{'content-type':'application/json',...headers},body:method === 'GET' ? undefined : '{}'});
    assert.ok(response.status===401 || response.status===403, JSON.stringify(headers));
    assert.equal(response.headers.get('set-cookie'),null, JSON.stringify(headers));
  }
  // A cookie that leaked to another program, without this tab's instance id, cannot write either.
  const opened = await fetch(base+'/api/access',{method:'POST',headers:{origin:base,'content-type':'application/json',...await opening(base)},body:'{}'});
  const cookie = opened.headers.get('set-cookie')!.split(';')[0];
  const write = await fetch(base+'/api/app/threads',{method:'POST',headers:{cookie,origin:base,'content-type':'application/json'},body:'{}'});
  assert.equal(write.status,409);
}));
