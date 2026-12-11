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
