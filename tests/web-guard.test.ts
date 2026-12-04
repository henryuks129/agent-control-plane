import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { startUi } from '../src/cli/ui.js';
import { allowedHostNames, hostRefusal } from '../src/cli/guard.js';

interface Reply { status: number; body: string }

/** Sends a request with a Host header of our choosing, which fetch does not allow. */
function send(port: number, options: { method?: string; path: string; host?: string; headers?: http.OutgoingHttpHeaders; body?: string }): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, method: options.method ?? 'GET', path: options.path, headers: { host: options.host ?? `127.0.0.1:${port}`, ...options.headers } }, response => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { body += chunk; });
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body }));
    });
    request.on('error', reject);
    request.end(options.body);
  });
}

function fakeAcp(calls: string[]) {
  return {
    listTasks: () => [{ id: 'TASK-UI', status: 'checkpointed', updated_at: 'now' }],
    patches: () => [{ id: 'PATCH-1' }],
    validatePatch: async () => { calls.push('validate'); return { valid: true }; },
    approvePatch: () => { calls.push('approve'); return { status: 'approved' }; },
    applyPatch: async () => { calls.push('apply'); return { status: 'applied' }; },
    config: { worktreeDir: 'worktrees', dataDir: '.data' },
  };
}

async function withUi(env: NodeJS.ProcessEnv, work: (port: number, calls: string[]) => Promise<void>) {
  const calls: string[] = [];
  const server = startUi(fakeAcp(calls) as any, 0, '127.0.0.1', env);
  await new Promise<void>(resolve => server.once('listening', () => resolve()));
  try { await work((server.address() as { port: number }).port, calls); }
  finally { await new Promise<void>(resolve => server.close(() => resolve())); }
}

test('a web page that renamed itself to this computer (DNS rebinding) is refused', async () => {
  await withUi({}, async port => {
    // The attacker's name resolves to 127.0.0.1, so the browser sends it as the Host.
    const read = await send(port, { path: '/api/dashboard', host: `attacker.example:${port}` });
    assert.equal(read.status, 403);
    const start = await send(port, { method: 'POST', path: '/api/sessions', host: `attacker.example:${port}`, headers: { 'content-type': 'application/json', origin: `http://attacker.example:${port}` }, body: JSON.stringify({ agent: 'codex', request: 'x', mode: 'edit' }) });
    assert.equal(start.status, 403);
  });
});

test('this computer and its addresses are served', async () => {
  await withUi({}, async port => {
    for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`, `100.69.1.2:${port}`]) {
      assert.equal((await send(port, { path: '/healthz', host })).status, 200, host);
    }
  });
});

test('names the operator configured are served', async () => {
  const env = { ACP_ALLOWED_HOSTS: 'acp.tailnet.example, box.local', ACP_PUBLIC_BASE_URL: 'https://acp.example.com' };
  await withUi(env, async port => {
    for (const host of ['acp.tailnet.example', `box.local:${port}`, 'acp.example.com']) {
      assert.equal((await send(port, { path: '/healthz', host })).status, 200, host);
    }
  });
});

test('allowed names come from the bind address and the configured addresses', () => {
  const names = allowedHostNames({ GITHUB_OAUTH_CALLBACK_URL: 'https://login.example.org/auth/github/callback' }, 'acp-box');
  assert.ok(names.has('login.example.org'));
  assert.ok(names.has('acp-box'));
  assert.ok(names.has('localhost'));
  assert.equal(hostRefusal('LOCALHOST:4317', names), undefined);
  assert.equal(hostRefusal(undefined, names), 'This request did not say which address it was sent to.');
  assert.match(hostRefusal('evil.example', names) ?? '', /not an address ACP answers on/);
});

test('patch decisions are refused from other websites and from form posts', async () => {
  await withUi({}, async (port, calls) => {
    const path = '/api/tasks/TASK-UI/patches/PATCH-1/approve';
    // A cross-site form or no-cors fetch cannot send JSON.
    assert.equal((await send(port, { method: 'POST', path })).status, 415);
    assert.equal((await send(port, { method: 'POST', path, headers: { 'content-type': 'text/plain' }, body: '{}' })).status, 415);
    assert.equal((await send(port, { method: 'POST', path, headers: { 'content-type': 'application/json', origin: 'https://evil.example' }, body: '{}' })).status, 403);
    assert.deepEqual(calls, []);
    const ok = await send(port, { method: 'POST', path, headers: { 'content-type': 'application/json', origin: `http://127.0.0.1:${port}` }, body: '{}' });
    assert.equal(ok.status, 200);
    assert.deepEqual(calls, ['approve']);
  });
});

test('signing out and saving keys are refused from other websites', async () => {
  await withUi({}, async port => {
    assert.equal((await send(port, { method: 'POST', path: '/auth/logout' })).status, 415);
    assert.equal((await send(port, { method: 'POST', path: '/api/credentials/nvidia', headers: { 'content-type': 'text/plain' }, body: '{"apiKey":"x"}' })).status, 415);
  });
});
