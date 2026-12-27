import test from 'node:test';
import assert from 'node:assert/strict';
import { needsThreadDetail, mergeThreadSummary, groupByTurn } from '../web/src/thread-state.js';

test('a first summary reloads missing detail and mismatched turn history',()=>{
 assert.equal(needsThreadDetail(null,2),true);
 assert.equal(needsThreadDetail(1,2),true);
 assert.equal(needsThreadDetail(2,2),false);
});
test('a stop summary retains turns added while the request was pending',()=>{
 const current={turns:2,turnsList:[1,2],status:'working'};
 assert.deepEqual(mergeThreadSummary(current,{status:'stopped'}),{turns:2,turnsList:[1,2],status:'stopped'});
 assert.equal(mergeThreadSummary(null,{status:'stopped'}),null);
});
test('events are grouped by turn in order, without requests, and without changing the input',()=>{
 const events=[{turn:1,kind:'request',seq:1},{turn:1,kind:'message',seq:2},{turn:2,kind:'action',seq:3},{turn:1,kind:'message',seq:4}];
 const copy=JSON.stringify(events);
 const grouped=groupByTurn(events);
 assert.deepEqual(grouped.get(1)?.map(event=>event.seq),[2,4]);
 assert.deepEqual(grouped.get(2)?.map(event=>event.seq),[3]);
 assert.equal(JSON.stringify(events),copy);
});

test('a load asked for while one runs waits for it, and runs once more after it, however many asked', async () => {
  const { coalesced } = await import('../web/src/thread-state.js');
  let running = 0;
  let most = 0;
  let runs = 0;
  const gates: Array<() => void> = [];
  const load = coalesced(async () => {
    runs++; running++; most = Math.max(most, running);
    await new Promise<void>(resolve => gates.push(resolve));
    running--;
  });
  const first = load();
  void load(); void load(); void load();
  assert.equal(runs, 1, 'nothing else starts while the first runs');
  gates.shift()!();
  await first;
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(runs, 2, 'one more run for everything asked meanwhile');
  gates.shift()!();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(runs, 2);
  assert.equal(most, 1, 'never two at once');
});

test('a load asked for meanwhile is skipped when the finished one already shows what was asked for', async () => {
  const { coalesced } = await import('../web/src/thread-state.js');
  let runs = 0;
  let wanted = 'idle|2';
  let loaded = '';
  const gates: Array<() => void> = [];
  const settle = () => new Promise(resolve => setTimeout(resolve, 0));
  const load = coalesced(async () => {
    runs++;
    const read = wanted; // what the server held when this load read it
    await new Promise<void>(resolve => gates.push(resolve));
    loaded = read;
  }, () => wanted !== loaded);
  // A summary with the same turns arrives while the first load runs.
  void load(); void load();
  gates.shift()!(); await settle();
  assert.equal(runs, 1, 'the first load already had what the summary asked for');
  // The status changes after a load read the thread: that still loads again.
  void load();
  wanted = 'working|3';
  void load();
  gates.shift()!(); await settle();
  assert.equal(runs, 3, 'a newer status loads again');
  gates.shift()!(); await settle();
  assert.equal(runs, 3);
});
