import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { accessGate } from '../src/app/access.js';

test('all API reads and writes need the instance token, including event streams', async () => {
  const token = 'test-instance-access-token';
  const gate = accessGate(token);
  const server = http.createServer((request, response) => {
    if (gate(request, response, new URL(request.url ?? '/', 'http://localhost'))) return;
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
