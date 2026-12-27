import test from 'node:test';
import assert from 'node:assert/strict';
import { requestAccess } from '../web/src/access.js';

function page(hash: string) {
  const seen = {replaced:undefined as string | undefined, redirected:undefined as string | undefined, shown:undefined as string | undefined};
  Object.assign(globalThis, {
    location:{hash, pathname:'/threads', search:'?x=1', replace:(to: string) => { seen.redirected = to; }},
    history:{replaceState:(_: unknown, __: string, to: string) => { seen.replaced = to; }},
    document:{
      createElement:() => ({setAttribute:() => {}, textContent:''}),
      getElementById:() => ({replaceChildren:(node: {textContent: string}) => { seen.shown = node.textContent; }}),
    },
  });
  return seen;
}

test('a code in the address is taken out of it, sent once in a header, and opens the workspace', async () => {
  const original = globalThis.fetch;
  const sent: Array<Record<string,string>> = [];
  globalThis.fetch = async (_input, init) => { sent.push(init?.headers as Record<string,string>); return new Response('{"authorized":true}', {status:200, headers:{'x-acp-instance-id':'one'}}); };
  const seen = page('#acp-code=single-use-code');
  try {
    assert.equal(await requestAccess(), true);
    // Removed before anything else, so it stays out of history.
    assert.equal(seen.replaced, '/threads?x=1');
    assert.equal(sent[0]['x-acp-open-code'], 'single-use-code');
  } finally { globalThis.fetch = original; }
});

test('a browser acp cannot match to this user is told in one sentence what to run, not sent to the sample', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({error:'To open this workspace, run `docker compose exec acp acp open` on the computer running acp.', open:'docker compose exec acp acp open'}), {status:401});
  const seen = page('');
  try {
    assert.equal(await requestAccess(), false);
    assert.equal(seen.redirected, undefined);
    assert.match(seen.shown ?? '', /^To open this workspace, run `docker compose exec acp acp open` on the computer running acp\.$/);
  } finally { globalThis.fetch = original; }
});

test('when the app is already showing, the notice goes over it and nothing on the page is lost', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({error:'To open this workspace, run `acp open` on the computer running acp.', open:'acp open'}), {status:401});
  const seen = page('');
  let replaced = false;
  const added: Array<{textContent: string}> = [];
  Object.assign(globalThis.document, {
    getElementById:() => ({childElementCount:3, replaceChildren:() => { replaced = true; }}),
    body:{append:(node: {textContent: string}) => { added.push(node); }},
    createElement:() => ({setAttribute:() => {}, textContent:'', style:{cssText:''}}),
  });
  try {
    assert.equal(await requestAccess(), false);
    assert.equal(replaced, false, 'the page and what was typed stay');
    assert.match(added[0]?.textContent ?? '', /run `acp open`/);
    void seen;
  } finally { globalThis.fetch = original; }
});

test('refusals show one notice, not one each, and it goes once access works again', async () => {
  const {accessFetch} = await import('../web/src/access.js');
  const original = globalThis.fetch;
  let refuse = true;
  globalThis.fetch = async input => input === '/api/access'
    ? (refuse ? new Response(JSON.stringify({error:'To open this workspace, run `acp open` on the computer running acp.', open:'acp open'}), {status:401}) : new Response('{}', {status:200, headers:{'x-acp-instance-id':'one'}}))
    : new Response('{}', {status:refuse ? 401 : 200});
  page('');
  const shown = new Set<object>();
  const removed = new Set<object>();
  Object.assign(globalThis.document, {
    getElementById:() => ({childElementCount:3, replaceChildren:() => {}}),
    body:{append:(node: {isConnected: boolean}) => { node.isConnected = true; shown.add(node); }},
    createElement:() => { const node = {setAttribute:() => {}, textContent:'', style:{cssText:''}, isConnected:false, remove:() => { removed.add(node); node.isConnected = false; }}; return node; },
  });
  try {
    for (let i = 0; i < 5; i++) await accessFetch('/api/app/threads');
    assert.equal(shown.size, 1, 'one notice');
    refuse = false;
    assert.equal((await accessFetch('/api/app/threads')).status, 200);
    assert.equal(removed.size, 1, 'gone once access works');
  } finally { globalThis.fetch = original; }
});
