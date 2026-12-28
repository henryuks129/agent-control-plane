// A message being written is kept while the app restarts (for an update,
// say): each composer saves its draft under its own key.

import test from 'node:test';
import assert from 'node:assert/strict';
import { draftKey, draftState, followDraft, loadDraft, saveDraft } from '../web/src/draft.js';

function memory() {
  const items = new Map<string, string>();
  return { getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => void items.set(key, value), removeItem: (key: string) => void items.delete(key), items };
}

test('each project and thread keeps its own draft, under a key the restart carries over', () => {
  const store = memory();
  assert.equal(draftKey('p1', 't1'), 'acp-draft:p1:t1', 'acp- keys are the ones a restart carries over');
  assert.notEqual(draftKey('p1', 'new'), draftKey('p2', 'new'));
  saveDraft(store, draftKey('p1', 't1'), 'half a thought');
  assert.equal(loadDraft(store, draftKey('p1', 't1')), 'half a thought');
  assert.equal(loadDraft(store, draftKey('p1', 't2')), '');
  saveDraft(store, draftKey('p1', 't1'), '   ');
  assert.equal(store.items.size, 0, 'an empty draft leaves nothing behind');
  saveDraft(store, draftKey('p1', 't1'), 'x'.repeat(300_000));
  assert.equal(loadDraft(store, draftKey('p1', 't1')).length, 200_000, 'a huge paste is kept only up to a limit');
  const full = { ...memory(), setItem: () => { throw new Error('QuotaExceededError'); } };
  assert.doesNotThrow(() => saveDraft(full, 'acp-draft:x', 'y'), 'a full storage never breaks typing');
});

test('a composer that moves to another project or thread shows that one\u2019s draft, and never writes over it', () => {
  const store = memory();
  saveDraft(store, draftKey('a', 'new'), 'for A');
  saveDraft(store, draftKey('b', 'new'), 'for B');
  let state = draftState(draftKey('a', 'new'), '', store);
  assert.equal(state.text, 'for A');
  state = followDraft(state, draftKey('b', 'new'), '', store);
  assert.equal(state.text, 'for B', 'the destination\u2019s own draft, loaded before anything is saved under its key');
  assert.equal(loadDraft(store, draftKey('b', 'new')), 'for B');
  // The same key and starting text again (an effect run twice, a re-render) change nothing.
  const typed = { ...state, text: 'for B, edited' };
  assert.equal(followDraft(typed, draftKey('b', 'new'), '', store), typed);
  // A new starting text replaces what is there.
  assert.equal(followDraft(typed, draftKey('b', 'new'), 'Fix the failing test', store).text, 'Fix the failing test');
});
