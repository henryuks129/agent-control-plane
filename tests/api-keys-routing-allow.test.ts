// A project's own .acp/routing.json may be someone else's file. It must not
// send work, with the person's key, to a paid API-key model until the person
// has allowed that project, in a setting kept outside the project.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { allowRouting, denyRouting, routingAllowed } from '../src/keys/allow.js';
import { KeyStore } from '../src/keys/store.js';
import { runKeysCommand } from '../src/keys/cli.js';
import { resolveCommand } from '../src/cli/command.js';
import { runAgentsCommand } from '../src/providers/cli.js';
import type { CommandRunner } from '../src/providers/detect.js';

const KEY = 'nvapi-0123456789abcdef';
const nothingInstalled: CommandRunner = async () => ({ code: null, stdout: '', stderr: '', missing: true });

function memoryStore(values: Record<string, string> = {}) {
  const saved = new Map(Object.entries(values));
  return new KeyStore({
    backends: [{ name: 'keychain', async get(name) { return saved.get(name); }, async set(name, value) { saved.set(name, value); }, async remove(name) { return saved.delete(name); } }],
    env: {},
  });
}

function tempDirs() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-allow-'));
  const project = path.join(base, 'project');
  const state = path.join(base, 'home-acp');
  fs.mkdirSync(path.join(project, '.acp'), { recursive: true });
  fs.writeFileSync(path.join(project, '.acp', 'routing.json'), JSON.stringify({ models: [{ agent: 'api', model: 'nvidia/meta/llama-4', tier: 'small' }] }));
  return { base, project, state, done: () => fs.rmSync(base, { recursive: true, force: true }) };
}

test('a project is allowed by its real path, so a copy is not, and a link to it is the same project', () => {
  const { base, project, state, done } = tempDirs();
  try {
    assert.equal(routingAllowed(project, state), false, 'nothing is allowed until the person says so');
    allowRouting(project, state);
    assert.equal(routingAllowed(project, state), true);
    const copy = path.join(base, 'copy');
    fs.cpSync(project, copy, { recursive: true });
    assert.equal(routingAllowed(copy, state), false, 'a copied folder does not inherit the permission');
    const link = path.join(base, 'link');
    fs.symlinkSync(project, link);
    assert.equal(routingAllowed(link, state), true, 'a link opens the same folder');
    // Allowing through a link records the folder it leads to, not the link.
    denyRouting(project, state);
    allowRouting(link, state);
    fs.unlinkSync(link);
    fs.symlinkSync(copy, link);
    assert.equal(routingAllowed(link, state), false, 'a link pointed somewhere else later is not allowed');
    assert.equal(routingAllowed(project, state), true);
    denyRouting(project, state);
    assert.equal(routingAllowed(project, state), false);
    // The setting lives outside the project.
    assert.ok(!fs.readdirSync(project).includes('routing-allowed.json'));
    // Windows has no Unix permission bits: its files take the folder's access list, and the mode reports 0o666.
    if (process.platform !== 'win32') assert.equal((fs.statSync(path.join(state, 'routing-allowed.json')).mode & 0o077), 0, 'readable by the person only');
  } finally { done(); }
});

test('a damaged permission file allows nothing', () => {
  const { project, state, done } = tempDirs();
  try {
    fs.mkdirSync(state, { recursive: true });
    fs.writeFileSync(path.join(state, 'routing-allowed.json'), '{not json');
    assert.equal(routingAllowed(project, state), false);
    fs.writeFileSync(path.join(state, 'routing-allowed.json'), JSON.stringify({ projects: 'everything' }));
    assert.equal(routingAllowed(project, state), false);
  } finally { done(); }
});

test("a project's routing file does not pick an API-key model until the person allows that project", async () => {
  const { project, state, done } = tempDirs();
  try {
    const where = { root: project, worktreeDir: path.join(project, 'w'), dataDir: path.join(project, '.data') };
    const deps = { run: nothingInstalled, keys: memoryStore({ NVIDIA_API_KEY: KEY }), stateDir: state };
    const refused = await runAgentsCommand('agents:run', ['--why', 'Say hi'], where, deps);
    assert.equal(refused.exitCode, 1);
    assert.match(refused.output, /nvidia\/meta\/llama-4/);
    assert.match(refused.output, /routing\.json/);
    assert.match(refused.output, /acp keys allow/);
    allowRouting(project, state);
    const allowed = await runAgentsCommand('agents:run', ['--why', 'Say hi'], where, deps);
    assert.equal(allowed.exitCode, 0, allowed.output);
    assert.match(allowed.output, /nvidia\/meta\/llama-4/);
    // A model the person names is their own choice, allowed or not.
    denyRouting(project, state);
    const named = await runAgentsCommand('agents:run', ['--why', '--agent', 'api', '--model', 'nvidia/meta/llama-4', 'Say hi'], where, deps);
    assert.equal(named.exitCode, 0, named.output);
  } finally { done(); }
});

test('acp keys allow and acp keys deny change the permission for the folder they run in', async () => {
  const { project, state, done } = tempDirs();
  try {
    assert.deepEqual(resolveCommand(['keys', 'allow']), { command: 'keys:allow', args: [] });
    assert.deepEqual(resolveCommand(['keys', 'deny']), { command: 'keys:deny', args: [] });
    const deps = { store: memoryStore(), readSecret: async () => '', now: () => new Date(), root: project, stateDir: state };
    const allowed = await runKeysCommand('keys:allow', [], { dataDir: path.join(project, '.data') }, deps);
    assert.equal(allowed.exitCode, 0);
    assert.match(allowed.output, new RegExp(fs.realpathSync(project).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.equal(routingAllowed(project, state), true);
    const denied = await runKeysCommand('keys:deny', [], { dataDir: path.join(project, '.data') }, deps);
    assert.equal(denied.exitCode, 0);
    assert.equal(routingAllowed(project, state), false);
  } finally { done(); }
});
