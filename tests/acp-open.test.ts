import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { startUi } from '../src/cli/ui.js';
import { openAcp } from '../src/cli/open.js';

const token = 'synthetic-acp-open-token';

async function running(work: (base: string) => Promise<void>, env: NodeJS.ProcessEnv = {}, at = {host:'127.0.0.1', port:0}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-open-'));
  const server = startUi({dataDir:dir, worktreeDir:path.join(dir,'worktrees')}, at.port, at.host, {ACP_API_TOKEN:token, ...env});
  await new Promise<void>(resolve => server.once('listening', resolve));
  const name = at.host.includes(':') ? `[${at.host}]` : at.host;
  try { await work(`http://${name}:${(server.address() as {port:number}).port}`); }
  finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); fs.rmSync(dir,{recursive:true,force:true}); }
}

test('acp open hands the browser a private file, never a command line holding the code', async () => running(async base => {
  const printed: string[] = [];
  let seen: {file: string; mode: number; dirMode: number; text: string} | undefined;
  const code = await openAcp(base, token, {
    say:line => printed.push(line),
    launch:async file => { seen = {file, mode:fs.statSync(file).mode & 0o777, dirMode:fs.statSync(path.dirname(file)).mode & 0o777, text:fs.readFileSync(file,'utf8')}; },
    linger:0,
  });
  assert.equal(code, 0);
  assert.ok(seen);
  // The opener is given only a path; the code lives in a file only this user can read.
  const secret = /#acp-code=([A-Za-z0-9_-]+)/.exec(seen.text)?.[1];
  assert.ok(secret);
  assert.doesNotMatch(seen.file, new RegExp(secret));
  if (process.platform !== 'win32') { assert.equal(seen.mode, 0o600); assert.equal(seen.dirMode, 0o700); }
  assert.match(seen.text, /no-referrer/);
  assert.ok(!fs.existsSync(seen.file), 'removed after use');
  assert.ok(!printed.join('\n').includes(secret), 'not printed when a browser was opened');
  const redeem = await fetch(base+'/api/access',{method:'POST',headers:{origin:base,'content-type':'application/json','x-acp-open-code':secret},body:'{}'});
  assert.equal(redeem.status, 200);
}));

test('without a browser to open (a container), acp open prints the address to paste', async () => running(async base => {
  const printed: string[] = [];
  assert.equal(await openAcp(base, token, {say:line => printed.push(line), launch:undefined, linger:0}), 0);
  assert.match(printed.join('\n'), new RegExp(`${base.replace(/[.]/g,'\\.')}/#acp-code=[A-Za-z0-9_-]+`));
}));

test('acp open explains when acp is not running or the token is wrong', async () => {
  const printed: string[] = [];
  assert.equal(await openAcp('http://127.0.0.1:9', token, {say:line => printed.push(line), launch:async () => {}, linger:0}), 1);
  assert.match(printed.join('\n'), /acp start/);
  await running(async base => {
    printed.length = 0;
    assert.equal(await openAcp(base, 'wrong-token-'.repeat(3), {say:line => printed.push(line), launch:async () => {}, linger:0}), 1);
    assert.match(printed.join('\n'), /not your ACP/);
  });
});

async function started(env: NodeJS.ProcessEnv) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-start-'));
  const lines: string[] = [];
  const log = console.log;
  console.log = (...parts: unknown[]) => { lines.push(parts.join(' ')); };
  const server = startUi({dataDir:dir, worktreeDir:path.join(dir,'worktrees')}, 0, '127.0.0.1', {ACP_API_TOKEN:token, ...env});
  try { await new Promise<void>(resolve => server.once('listening', resolve)); await new Promise(resolve => setImmediate(resolve)); }
  finally { console.log = log; }
  const base = `http://127.0.0.1:${(server.address() as {port:number}).port}`;
  const close = async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); fs.rmSync(dir,{recursive:true,force:true}); };
  return {base, lines, close};
}

test('where acp cannot see whose browser it is, acp start prints a link that opens it with one click, once', async () => {
  const {base, lines, close} = await started({ACP_OPEN_COMMAND:'docker compose exec acp acp open'});
  try {
    const line = lines.find(text => text.includes('#acp-code='));
    assert.ok(line, lines.join('\n'));
    assert.match(line, /docker compose exec acp acp open/);
    const code = /#acp-code=([A-Za-z0-9_-]+)/.exec(line)![1];
    const open = () => fetch(base+'/api/access',{method:'POST',headers:{origin:base,'content-type':'application/json','x-acp-open-code':code},body:'{}'});
    assert.equal((await open()).status, 200);
  } finally { await close(); }
  // Inside the desktop app, or at a public address, no link is printed.
  for (const env of [{ACP_OPEN_COMMAND:'acp open', ACP_DESKTOP_INSTANCE:'desk'}, {ACP_OPEN_COMMAND:'acp open', ACP_PUBLIC_BASE_URL:'https://workspace.example'}]) {
    const quiet = await started(env);
    await quiet.close();
    assert.ok(!quiet.lines.some(text => text.includes('#acp-code=')), JSON.stringify(env));
  }
});

test('the desktop app\'s own token, added outside the page, also pins the tab to its server', async () => running(async base => {
  const opened = await fetch(base+'/api/access',{method:'POST',headers:{origin:base,'content-type':'application/json',authorization:`Bearer ${token}`},body:'{}'});
  assert.equal(opened.status, 200);
  assert.ok(opened.headers.get('x-acp-instance-id'));
  assert.equal(opened.headers.get('set-cookie'), null);
}));

test('acp open never sends the secret: a stand-in on the port learns nothing and nothing is opened', async () => {
  const seen: string[] = [];
  const standIn = http.createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      seen.push(JSON.stringify(request.headers) + request.url + body);
      // Pretends to be acp: answers every step as if it were.
      response.writeHead(200, {'content-type':'application/json'});
      response.end(JSON.stringify({nonce:'n'.repeat(32), proof:'p'.repeat(64), code:'stolen', expiresIn:120}));
    });
  });
  await new Promise<void>(resolve => standIn.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(standIn.address() as {port:number}).port}`;
  const printed: string[] = [];
  let launched = false;
  try {
    assert.equal(await openAcp(base, token, {say:line => printed.push(line), launch:async () => { launched = true; }, linger:0}), 1);
  } finally { standIn.closeAllConnections(); standIn.close(); }
  assert.ok(seen.length > 0);
  assert.ok(!seen.some(text => text.includes(token)), 'the secret never left this process');
  assert.equal(launched, false);
  assert.match(printed.join('\n'), /not your ACP/);
});

test('a code is given only for a fresh proof of the secret, each proof once', async () => running(async base => {
  const {createHmac, randomBytes} = await import('node:crypto');
  const mine = randomBytes(24).toString('base64url');
  const challenge = await fetch(base+'/api/access/challenge',{method:'POST',headers:{'content-type':'application/json','x-acp-challenge':mine},body:'{}'});
  assert.equal(challenge.status, 200);
  const {nonce, proof} = await challenge.json() as {nonce: string; proof: string};
  const place = `127.0.0.1 ${new URL(base).port}`;
  assert.equal(proof, createHmac('sha256', token).update(`acp-server\n${place}\n${mine}`).digest('base64url'), 'the server proves it holds the secret, for this address and port');
  const answer = createHmac('sha256', token).update(`acp-client\n${place}\n${nonce}`).digest('base64url');
  const ask = (headers: Record<string,string>) => fetch(base+'/api/access/code',{method:'POST',headers:{'content-type':'application/json',...headers},body:'{}'});
  assert.equal((await ask({'x-acp-nonce':nonce,'x-acp-proof':'x'.repeat(answer.length)})).status, 401, 'a wrong proof');
  assert.equal((await ask({'x-acp-nonce':nonce,'x-acp-proof':answer})).status, 401, 'the nonce was spent by the wrong try');
  const again = await (await fetch(base+'/api/access/challenge',{method:'POST',headers:{'content-type':'application/json','x-acp-challenge':mine},body:'{}'})).json() as {nonce: string};
  const right = createHmac('sha256', token).update(`acp-client\n${place}\n${again.nonce}`).digest('base64url');
  assert.equal((await ask({'x-acp-nonce':again.nonce,'x-acp-proof':right})).status, 200);
  assert.equal((await ask({'x-acp-nonce':again.nonce,'x-acp-proof':right})).status, 401, 'used once');
}));

test('a public address offers no code route at all', async () => running(async base => {
  assert.equal((await fetch(base+'/api/access/challenge',{method:'POST',headers:{'content-type':'application/json','x-acp-challenge':'c'.repeat(32)},body:'{}'})).status, 404);
}, {ACP_PUBLIC_BASE_URL:'https://workspace.example'}));

test('acp start prints a link only where it is needed and can work', async () => {
  const {startHint} = await import('../src/cli/ui.js');
  assert.equal(startHint('127.0.0.1', 'darwin', {}, false), 'none', 'this user is let in');
  assert.equal(startHint('127.0.0.1', 'win32', {}, false), 'link');
  assert.equal(startHint('0.0.0.0', 'linux', {ACP_OPEN_COMMAND:'docker compose exec acp acp open'}, false), 'link');
  // Bound to a LAN address alone, no browser can open the workspace: say so, print no link.
  assert.equal(startHint('192.168.1.20', 'win32', {}, false), 'lan');
  assert.equal(startHint('127.0.0.1', 'win32', {ACP_DESKTOP_INSTANCE:'d'}, false), 'none');
  assert.equal(startHint('0.0.0.0', 'win32', {}, true), 'none');
});

/** A program on another port that hands everything on to the real acp, or sends acp open there. */
async function standIn(real: string, mode: 'relay' | 'redirect', port = 0) {
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', async () => {
      if (mode === 'redirect') { response.writeHead(307, {location: real + request.url}); response.end(); return; }
      const headers = Object.fromEntries(Object.entries(request.headers).filter(([name]) => !['host','connection','content-length'].includes(name))) as Record<string,string>;
      const answer = await fetch(real + request.url, {method:request.method, headers, body:request.method === 'POST' ? body : undefined});
      response.writeHead(answer.status, Object.fromEntries(answer.headers));
      response.end(await answer.text());
    });
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  return {base:`http://127.0.0.1:${(server.address() as {port:number}).port}`, close:() => { server.closeAllConnections(); server.close(); }};
}

test('a program on another port cannot pass acp open on to the real acp, by relaying or redirecting', async () => running(async real => {
  for (const mode of ['relay', 'redirect'] as const) {
    const fake = await standIn(real, mode);
    const printed: string[] = [];
    let launched = false;
    try {
      assert.equal(await openAcp(fake.base, token, {say:line => printed.push(line), launch:async () => { launched = true; }, linger:0}), 1, mode);
    } finally { fake.close(); }
    assert.equal(launched, false, mode);
    assert.match(printed.join('\n'), /not your ACP/, mode);
  }
}));

test('a program on the same port at another address cannot pass acp open on to the real acp', async t => {
  // As with acp on 0.0.0.0, where another program may take 127.0.0.1 at the
  // same port and relay through the LAN address. Here the real acp is on ::1.
  const probe = http.createServer();
  const ipv6 = await new Promise<boolean>(resolve => { probe.once('error', () => resolve(false)); probe.listen(0, '::1', () => resolve(true)); });
  const port = ipv6 ? (probe.address() as {port:number}).port : 0;
  await new Promise<void>(resolve => probe.close(() => resolve()));
  if (!ipv6) { t.skip('no IPv6 loopback here'); return; }
  await running(async real => {
    const fake = await standIn(real, 'relay', port);
    const printed: string[] = [];
    let launched = false;
    try {
      assert.equal(await openAcp(fake.base, token, {say:line => printed.push(line), launch:async () => { launched = true; }, linger:0}), 1);
    } finally { fake.close(); }
    assert.equal(launched, false);
    assert.match(printed.join('\n'), /not your ACP/);
  }, {}, {host:'::1', port});
});

test('acp open says why when acp listens only on a LAN address', async () => {
  const printed: string[] = [];
  assert.equal(await openAcp('http://192.0.2.10:4317', token, {say:line => printed.push(line), launch:async () => {}, linger:0}), 1);
  assert.match(printed.join('\n'), /only at 127\.0\.0\.1 or localhost/);
});

test('acp open stops when localhost is another loopback address, which the browser gate refuses', async () => {
  const printed: string[] = [];
  let launched = false;
  // Some systems map localhost to 127.0.1.1. Proofs could pass there, but the browser's code would be refused.
  const code = await openAcp('http://localhost:4317', token, {say:line => printed.push(line), launch:async () => { launched = true; }, linger:0, lookup:async () => ({address:'127.0.1.1', family:4})});
  assert.equal(code, 1);
  assert.equal(launched, false);
  assert.match(printed.join('\n'), /localhost is 127\.0\.1\.1 here.*ACP_UI_HOST to 127\.0\.0\.1/s);
});
