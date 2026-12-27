// A message being written is kept while the app restarts (for an update,
// say): each composer saves its draft under its own key.

import test from 'node:test';
import assert from 'node:assert/strict';
import { draftKey, loadDraft, saveDraft } from '../web/src/draft.js';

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
