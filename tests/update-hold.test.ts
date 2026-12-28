// While the desktop app installs an update, acp's server starts no turn:
// the app holds it just before its last check that no agent works, and the
// hold lasts until the app quits.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startUi } from '../src/cli/ui.js';
import { holdable } from '../src/cli/hold.js';
import type { SessionDeps } from '../src/sessions/service.js';

test('a held server starts no worker, and says why', () => {
  let started = 0;
  const deps = { startWorker: () => { started++; return 42; } } as unknown as SessionDeps;
  const hold = holdable();
  const wrapped = hold.wrap(deps);
  assert.equal(wrapped.startWorker('s-a'), 42);
  hold.set(true);
  assert.throws(() => wrapped.startWorker('s-b'), /installing an update/);
  assert.equal(started, 1);
  assert.equal(hold.held(), true);
  hold.set(false);
  assert.equal(wrapped.startWorker('s-c'), 42);
});

test('only the desktop app, with its token, can hold the server', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-hold-'));
  const token = 'hold-test-token-0123456789abcdef';
  const server = startUi({ dataDir, worktreeDir: path.join(dataDir, 'worktrees') }, 0, '127.0.0.1', { ACP_API_TOKEN: token });
  await new Promise<void>((resolve, reject) => { server.once('listening', () => resolve()); server.once('error', reject); });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const post = (body: unknown, auth = true) => fetch(`${base}/api/desktop/hold`, { method: 'POST', headers: { 'content-type': 'application/json', ...(auth ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
  try {
    assert.equal((await post({ on: true }, false)).status, 401);
    const on = await post({ on: true });
    assert.equal(on.status, 200);
    assert.deepEqual(await on.json(), { held: true });
    assert.deepEqual(await (await post({ on: false })).json(), { held: false });
    assert.equal((await post({ on: 'yes' })).status, 400);
    // While held, a new thread or follow-up is refused before anything is recorded.
    await post({ on: true });
    for (const route of ['/api/app/threads', '/api/app/threads/s-abc/messages', '/api/app/threads/s-abc/queue/resume', '/api/sessions', '/api/sessions/s-abc/messages']) {
      const refused = await fetch(`${base}${route}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: '{}' });
      assert.equal(refused.status, 409, route);
      assert.match(((await refused.json()) as { error: string }).error, /installing an update/);
    }
    await post({ on: false });
    const free = await fetch(`${base}/api/app/threads`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: '{}' });
    assert.notEqual(free.status, 409, 'let go, it is no longer refused for the update');
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('the hold takes only the desktop app’s bearer token, not a browser session', async () => {
  const { holdAllowed } = await import('../src/cli/hold.js');
  const token = 'hold-test-token-0123456789abcdef';
  assert.equal(holdAllowed(`Bearer ${token}`, token), true);
  assert.equal(holdAllowed(undefined, token), false);
  assert.equal(holdAllowed(`Bearer ${token}x`, token), false);
  assert.equal(holdAllowed('Bearer ', ''), false);
});
