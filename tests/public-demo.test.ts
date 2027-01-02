import { test } from 'node:test';
import assert from 'node:assert/strict';
import { api, subscribe, currentProject, setProject } from '../src/app/demo.js';

test('public demo reads sample data without a network or browser', async () => {
  assert.equal((await api.projects()).projects[0].name, 'Sample project');
  const thread = await api.thread((await api.threads()).threads[0].id);
  assert.ok(thread.turnsList.length > 0);
  const events: unknown[] = [];
  const close = subscribe(thread.id, message => events.push(message), () => {});
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(events.length > 0);
  close();
  const memory = await api.memory(); memory.knowledge = 'changed';
  assert.notEqual((await api.memory()).knowledge, 'changed');
});

test('public demo refuses actions that could start work or change user data', async () => {
  for (const action of [
    () => api.start({agent:'codex',request:'run'}),
    () => api.send('sample-thread','run'), () => api.stop('sample-thread'),
    () => api.decide('sample-thread',{verdict:'approved',revision:'sample'}),
    () => api.connect('codex'), () => api.addProject('/private'),
    () => api.cloneProject('https://example.com/repo','/private'),
    () => api.removeProject('sample'), () => api.upload(new File(['hello'],'sample.txt')),
  ]) await assert.rejects(action, /demo/i);
});

test('the current project uses the live default selection', () => {
  assert.equal(currentProject(), null);
  setProject(null);
  assert.equal(currentProject(), null);
});

test('preview keeps imported chats private', async () => {
  assert.deepEqual(await api.chats(), { chats: [] });
  assert.deepEqual(await api.searchChats('private'), { hits: [] });
  await assert.rejects(api.importChats('all'), /demo/i);
});
