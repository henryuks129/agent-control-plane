import test from 'node:test';
import assert from 'node:assert/strict';
import { needsThreadDetail, mergeThreadSummary } from '../web/src/thread-state.js';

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
