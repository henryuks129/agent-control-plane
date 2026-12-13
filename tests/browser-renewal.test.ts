import test from 'node:test';
import assert from 'node:assert/strict';
import { accessFetch } from '../web/src/access.js';

test('expired browser sessions on the same instance renew once without replaying accepted writes', async () => {
  const original = globalThis.fetch;
  const calls: string[] = [];
  let protectedCalls = 0;
  globalThis.fetch = async input => {
    calls.push(String(input));
    if (input === '/api/access') return new Response('{}',{status:200,headers:{'x-acp-instance-id':'original'}});
    return new Response('{}',{status:++protectedCalls===1 ? 401 : 200});
  };
  try {
    assert.equal((await accessFetch('/api/app/threads',{method:'POST',body:'{"request":"once"}'})).status,200);
    assert.deepEqual(calls,['/api/app/threads','/api/access','/api/app/threads']);
    calls.length = 0;
    assert.equal((await accessFetch('/api/app/threads',{method:'POST',body:'{}'})).status,200);
    assert.deepEqual(calls,['/api/app/threads']);
  } finally {globalThis.fetch=original;}
});

test('concurrent API and event-stream refusals share one renewal and retry at most once', async () => {
  const original = globalThis.fetch;
  let renewals = 0;
  const counts = new Map<string,number>();
  globalThis.fetch = async input => {
    if (input === '/api/access') {renewals++;await new Promise(resolve=>setTimeout(resolve,10));return new Response('{}',{status:200,headers:{'x-acp-instance-id':'original'}});}
    const route = String(input);counts.set(route,(counts.get(route)??0)+1);
    return new Response('{}',{status:401});
  };
  try {
    const responses = await Promise.all([accessFetch('/api/app/threads'),accessFetch('/api/app/threads/a/events')]);
    assert.deepEqual(responses.map(response=>response.status),[401,401]);
    assert.equal(renewals,1);
    assert.equal(counts.get('/api/app/threads'),2);
    assert.equal(counts.get('/api/app/threads/a/events'),2);
  } finally {globalThis.fetch=original;}
});

test('non-auth failures and non-reusable request bodies are not replayed', async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {calls++;return new Response('{}',{status:calls===1?409:401});};
  try {
    assert.equal((await accessFetch('/api/app/threads',{method:'POST',body:'{}'})).status,409);
    assert.equal((await accessFetch('/api/app/attachments',{method:'POST',body:new Blob(['sample'])})).status,401);
    assert.equal(calls,2);
  } finally {globalThis.fetch=original;}
});

test('a successor instance cannot receive a replayed browser write', async () => {
  const original = globalThis.fetch;
  let instance = 'original';
  let writes = 0;
  globalThis.fetch = async input => {
    if (input === '/api/access') return new Response('{}',{headers:{'x-acp-instance-id':instance}});
    if (input === '/read') return new Response('{}',{status:401});
    writes++;
    return new Response('{}',{status:401});
  };
  try {
    await accessFetch('/read');
    instance = 'successor';
    assert.equal((await accessFetch('/write',{method:'POST',body:'{}'})).status,401);
    assert.equal(writes,1);
  } finally { globalThis.fetch = original; }
});
