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
    assert.match(printed.join('\n'), /refused/);
  });
});
