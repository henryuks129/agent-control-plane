import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startUi } from '../src/cli/ui.js';
import { openAcp } from '../src/cli/open.js';

const token = 'synthetic-acp-open-token';

async function running(work: (base: string) => Promise<void>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-open-'));
  const server = startUi({dataDir:dir, worktreeDir:path.join(dir,'worktrees')}, 0, '127.0.0.1', {ACP_API_TOKEN:token});
  await new Promise<void>(resolve => server.once('listening', resolve));
  try { await work(`http://127.0.0.1:${(server.address() as {port:number}).port}`); }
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
    assert.match(printed.join('\n'), /different ACP/);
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
