import test from 'node:test';
import assert from 'node:assert/strict';
import { accessGate } from '../src/app/access.js';
import type { Owner } from '../src/app/owner.js';

const token = 'synthetic-browser-open-token';

// The same object, not a copy, so a test can close the connection mid-check.
function withDefaults(socket: Record<string,unknown>) {
  for (const [key, value] of Object.entries({remoteAddress:'127.0.0.1', remotePort:52000, localAddress:'127.0.0.1', localPort:4317, destroyed:false})) if (!(key in socket)) socket[key] = value;
  return socket;
}

function harness(options: Parameters<typeof accessGate>[1]) {
  const gate = accessGate(token, options);
  return async (changes: {method?: string; headers?: Record<string,string>; socket?: Record<string,unknown>; path?: string} = {}) => {
    const headers: Record<string,string> = {};
    let body = '';
    const response = {status:0, setHeader:(key:string,value:string)=>{headers[key.toLowerCase()]=value;}, writeHead:(status:number,extra:Record<string,string> = {})=>{response.status=status;for (const [k,v] of Object.entries(extra)) headers[k.toLowerCase()]=v;}, end:(text='')=>{body=text;}};
    const request = {method:changes.method ?? 'POST', headers:{host:'127.0.0.1:4317', origin:'http://127.0.0.1:4317', 'sec-fetch-site':'same-origin', ...changes.headers}, socket:withDefaults(changes.socket ?? {})};
    // As the server does: the address comes from the Host the browser sent.
    await gate(request as any, response as any, new URL(`http://${request.headers.host}${changes.path ?? '/api/access'}`));
    return {status:response.status, headers, body:body ? JSON.parse(body) : undefined};
  };
}
const owner = (answer: Owner | Error) => async () => { if (answer instanceof Error) throw answer; return answer; };
const mint = async (call: ReturnType<typeof harness>) => (await call({path:'/api/access/code', headers:{authorization:`Bearer ${token}`, origin:'', 'sec-fetch-site':''}})).body.code as string;

test('a browser owned by this user opens a session; one owned by another user is refused outright', async () => {
  const same = await harness({local:true, codes:true, owner:owner('same')})();
  assert.equal(same.status, 200);
  assert.match(same.headers['set-cookie'], /HttpOnly/);
  const other = await harness({local:true, codes:true, owner:owner('other')})();
  assert.equal(other.status, 401);
  assert.equal(other.headers['set-cookie'], undefined);
  // A definite other user is not offered the code route.
  assert.equal(other.body.open, undefined);
});

test('when the owner cannot be shown, the browser is refused and told what to run', async () => {
  for (const answer of ['unknown', new Error('lsof timed out')] as const) {
    const refused = await harness({local:true, codes:true, owner:owner(answer)})();
    assert.equal(refused.status, 401);
    assert.equal(refused.headers['set-cookie'], undefined);
    assert.equal(refused.body.open, 'acp open');
  }
  const docker = await harness({local:false, codes:true, openCommand:'docker compose exec acp acp open', owner:owner('same')})({socket:{remoteAddress:'172.17.0.1'}});
  assert.equal(docker.status, 401);
  assert.equal(docker.body.open, 'docker compose exec acp acp open');
  // Where codes are off (a public address), no command is offered.
  assert.equal((await harness({local:false, codes:false, owner:owner('unknown')})()).body.open, undefined);
});

test('a connection that closes during the check gets no session', async () => {
  const socket = {remoteAddress:'127.0.0.1', remotePort:52000, localAddress:'127.0.0.1', localPort:4317, destroyed:false};
  const gate = harness({local:true, codes:true, owner:async () => { socket.destroyed = true; return 'same'; }});
  const closed = await gate({socket});
  assert.notEqual(closed.status, 200);
  assert.equal(closed.headers['set-cookie'], undefined);
});

test('a single-use code from the token holder opens one session and nothing more', async () => {
  let now = 1000;
  const call = harness({local:false, codes:true, owner:owner('unknown'), now:() => now});
  // Only the token holder can ask for a code.
  assert.equal((await call({path:'/api/access/code'})).status, 401);
  const code = await mint(call);
  assert.match(code, /^[A-Za-z0-9_-]{22,}$/);
  const opened = await call({headers:{'x-acp-open-code':code}, socket:{remoteAddress:'172.17.0.1'}});
  assert.equal(opened.status, 200);
  assert.match(opened.headers['set-cookie'], /HttpOnly/);
  assert.ok(opened.headers['x-acp-instance-id']);
  // A browser session cannot mint codes for itself.
  const cookie = opened.headers['set-cookie'].split(';')[0];
  assert.equal((await call({path:'/api/access/code', headers:{cookie, 'x-acp-instance-id':opened.headers['x-acp-instance-id']}})).status, 401);
  assert.equal((await call({headers:{'x-acp-open-code':code}})).status, 401, 'used twice');
  const late = await mint(call);
  now += 121_000;
  assert.equal((await call({headers:{'x-acp-open-code':late}})).status, 401, 'expired');
});

test('wrong guesses spend every outstanding code', async () => {
  const call = harness({local:false, codes:true, owner:owner('unknown')});
  const code = await mint(call);
  for (let i = 0; i < 5; i++) assert.equal((await call({headers:{'x-acp-open-code':'x'.repeat(code.length)}})).status, 401);
  assert.equal((await call({headers:{'x-acp-open-code':code}})).status, 401);
  assert.equal((await call({headers:{'x-acp-open-code':await mint(call)}})).status, 200, 'a new code works');
});

test('codes are refused from forwarded, foreign or another user\'s requests, and where codes are off', async () => {
  const call = harness({local:true, codes:true, owner:owner('unknown')});
  for (const headers of <Array<Record<string,string>>>[{'x-forwarded-for':'192.0.2.1'}, {forwarded:'for=192.0.2.1'}, {origin:'http://outside.example'}, {'sec-fetch-site':'cross-site'}, {host:'192.0.2.1:4317', origin:'http://192.0.2.1:4317'}]) {
    const result = await call({headers:{...headers, 'x-acp-open-code':await mint(call)}});
    assert.equal(result.status, 401, JSON.stringify(headers));
    assert.equal(result.headers['set-cookie'], undefined);
  }
  const other = harness({local:true, codes:true, owner:owner('other')});
  assert.equal((await other({headers:{'x-acp-open-code':await mint(other)}})).status, 401);
  const off = harness({local:false, codes:false, owner:owner('unknown')});
  assert.equal((await off({path:'/api/access/code', headers:{authorization:`Bearer ${token}`}})).status, 404);
});

test('any good code that arrives is spent, even where it was not needed', async () => {
  let answer: Owner = 'same';
  const call = harness({local:true, codes:true, owner:async () => answer});
  const code = await mint(call);
  assert.equal((await call({headers:{'x-acp-open-code':code}})).status, 200, 'this user, code not needed');
  answer = 'unknown';
  assert.equal((await call({headers:{'x-acp-open-code':code}})).status, 401, 'but it was spent');
  const signedIn = await call({headers:{'x-acp-open-code':await mint(call)}});
  const cookie = signedIn.headers['set-cookie'].split(';')[0];
  const second = await mint(call);
  assert.equal((await call({headers:{cookie, 'x-acp-open-code':second}})).status, 200, 'already signed in');
  assert.equal((await call({headers:{'x-acp-open-code':second}})).status, 401, 'another browser cannot use it after');
});

test('a challenge lasts a minute', async () => {
  const {proofOf, placeOf} = await import('../src/app/access.js');
  let now = 1000;
  const call = harness({local:false, codes:true, owner:owner('unknown'), now:() => now});
  const asked = await call({path:'/api/access/challenge', headers:{'x-acp-challenge':'c'.repeat(32)}});
  assert.equal(asked.status, 200);
  const nonce = asked.body.nonce as string;
  now += 61_000;
  const late = await call({path:'/api/access/code', headers:{'x-acp-nonce':nonce, 'x-acp-proof':proofOf(token, 'client', placeOf('127.0.0.1', 4317), nonce)}});
  assert.equal(late.status, 401);
});

test('both sides write an address and port the same way', async () => {
  const {placeOf} = await import('../src/app/access.js');
  assert.equal(placeOf('::ffff:127.0.0.1', 4317), placeOf('127.0.0.1', '4317'), 'IPv4 reaching an IPv6 socket');
  assert.equal(placeOf('[::1]', 4317), placeOf('::1', 4317), 'brackets from an address');
  assert.notEqual(placeOf('192.168.1.20', 4317), placeOf('127.0.0.1', 4317));
});
