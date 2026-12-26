import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { estimateSize } from '../src/routing/size.js';
import { DEFAULT_ROUTING, loadRouting, type RoutingConfig } from '../src/routing/tiers.js';
import { chooseModel, describeChoice, type Available } from '../src/routing/route.js';
import { unknownUsage, type UsageSource } from '../src/routing/usage.js';
import { runAgentsCommand } from '../src/providers/cli.js';
import type { CommandResult, CommandRunner } from '../src/providers/detect.js';

// ---- Task size ----

test('a rename in one file is small', () => {
  const size = estimateSize({ request: 'rename parseStatus to readStatus', mode: 'edit', files: ['src/providers/registry.ts'] });
  assert.equal(size.size, 'S');
  assert.ok(size.reasons.some(reason => reason.includes('rename')));
});

test('a typo fix is small', () => {
  assert.equal(estimateSize({ request: 'fix the typo in the README', mode: 'edit', files: [] }).size, 'S');
});

test('a question about the code is small', () => {
  assert.equal(estimateSize({ request: 'what does resolveMemory return?', mode: 'ask', files: [] }).size, 'S');
});

test('a one-file fix is small', () => {
  assert.equal(estimateSize({ request: 'fix the null check', mode: 'edit', files: ['src/a.ts'] }).size, 'S');
});

test('a multi-file feature with tests is large', () => {
  const size = estimateSize({
    request: 'implement a usage window feature across the CLI and the server, with tests',
    mode: 'edit',
    files: ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts', 'src/e.ts'],
  });
  assert.equal(size.size, 'L');
  assert.ok(size.reasons.some(reason => reason.includes('5 files')));
});

test('architecture work and hard debugging are large', () => {
  assert.equal(estimateSize({ request: 'redesign the architecture of the task queue', mode: 'edit', files: [] }).size, 'L');
  assert.equal(estimateSize({ request: 'debug the race condition that makes the merge queue hang', mode: 'edit', files: [] }).size, 'L');
});

test('an ordinary change to a few files is medium', () => {
  assert.equal(estimateSize({ request: 'add a --json flag to acp runs', mode: 'edit', files: ['src/providers/runs-cli.ts', 'tests/runs.test.ts'] }).size, 'M');
});

test('a planner estimate wins over the signals, and says so', () => {
  const size = estimateSize({ request: 'rename x', mode: 'edit', files: [], planned: 'L' });
  assert.deepEqual(size, { size: 'L', score: 0, reasons: ['the planner estimated L'] });
});

test('the estimate is deterministic', () => {
  const input = { request: 'refactor the memory module', mode: 'edit' as const, files: ['src/memory/store.ts'] };
  assert.deepEqual(estimateSize(input), estimateSize(input));
});

test('words inside other words do not count', () => {
  // "prefix" contains "fix"; "testimony" contains "test"; neither is a signal.
  const size = estimateSize({ request: 'prefix testimony', mode: 'ask', files: [] });
  assert.ok(!size.reasons.some(reason => reason.includes('test')));
});

// ---- Tiers from configuration ----

test('every built-in model names a known agent and a tier', () => {
  for (const entry of DEFAULT_ROUTING.models) {
    assert.ok(['claude', 'codex', 'opencode'].includes(entry.agent), entry.agent);
    assert.ok(['small', 'standard', 'strong'].includes(entry.tier), entry.tier);
  }
});

test('the built-in tiers give each paid agent a small and a strong model', () => {
  for (const agent of ['claude', 'codex']) {
    const tiers = DEFAULT_ROUTING.models.filter(entry => entry.agent === agent).map(entry => entry.tier);
    assert.ok(tiers.includes('small') && tiers.includes('strong'), agent);
  }
});

test('a project file replaces the built-in model list', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-routing-'));
  fs.mkdirSync(path.join(root, '.acp'));
  fs.writeFileSync(path.join(root, '.acp', 'routing.json'), JSON.stringify({ models: [{ agent: 'codex', model: 'gpt-6-luna', tier: 'small' }] }));
  const config = loadRouting(root);
  assert.deepEqual(config.models, [{ agent: 'codex', model: 'gpt-6-luna', tier: 'small' }]);
  assert.deepEqual(config.fallback, DEFAULT_ROUTING.fallback);
});

test('a broken project file is reported, not ignored', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-routing-'));
  fs.mkdirSync(path.join(root, '.acp'));
  fs.writeFileSync(path.join(root, '.acp', 'routing.json'), JSON.stringify({ models: [{ agent: 'nobody', model: 'x', tier: 'small' }] }));
  assert.throws(() => loadRouting(root), /routing\.json/);
});

test('no project file means the built-in tiers', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-routing-'));
  assert.deepEqual(loadRouting(root), DEFAULT_ROUTING);
});

// ---- Choosing a model ----

const CONFIG: RoutingConfig = {
  models: [
    { agent: 'claude', model: 'haiku', tier: 'small' },
    { agent: 'claude', model: 'sonnet', tier: 'standard' },
    { agent: 'claude', model: 'opus', tier: 'strong' },
    { agent: 'codex', model: 'gpt-6-luna', tier: 'small' },
    { agent: 'codex', model: 'gpt-6-astra', tier: 'strong' },
    { agent: 'opencode', model: 'opencode/free-small', tier: 'small', free: true },
  ],
  fallback: { S: ['small', 'standard'], M: ['standard', 'strong', 'small'], L: ['strong', 'standard'] },
  lowCapacity: 0.15,
};
const ALL: Available = { claude: true, codex: true, opencode: true };
const small = estimateSize({ request: 'fix the typo in the README', mode: 'edit', files: [] });
const large = estimateSize({ request: 'redesign the architecture of the task queue', mode: 'edit', files: [] });
const usage = (table: Record<string, number>): UsageSource => ({ remainingCapacity: agent => table[agent] });

test('small and large tasks get different tiers and different models', () => {
  const s = chooseModel({ size: small, config: CONFIG, available: ALL, usage: unknownUsage });
  const l = chooseModel({ size: large, config: CONFIG, available: ALL, usage: unknownUsage });
  assert.equal(s.tier, 'small');
  assert.equal(l.tier, 'strong');
  assert.notEqual(`${s.agent}/${s.model}`, `${l.agent}/${l.model}`);
});

test('a free model comes first within a tier, so paid plans are kept for work that needs them', () => {
  const s = chooseModel({ size: small, config: CONFIG, available: ALL, usage: unknownUsage });
  assert.deepEqual([s.agent, s.model], ['opencode', 'opencode/free-small']);
});

test('the agent with the most room left is chosen among paid models', () => {
  const l = chooseModel({ size: large, config: CONFIG, available: ALL, usage: usage({ claude: 0.3, codex: 0.9 }) });
  assert.deepEqual([l.agent, l.model], ['codex', 'gpt-6-astra']);
});

test('a plan that is nearly used up is skipped, and the reason is kept', () => {
  const l = chooseModel({ size: large, config: CONFIG, available: ALL, usage: usage({ claude: 0.05, codex: 0.9 }) });
  assert.deepEqual([l.agent, l.model], ['codex', 'gpt-6-astra']);
  assert.ok(l.skipped.some(line => line.includes('opus') && line.includes('5%')));
});

test('when no model of the wanted tier can run, the next tier in the fallback order is used', () => {
  const l = chooseModel({
    size: large, config: CONFIG, available: { claude: true, codex: false, opencode: true }, usage: unknownUsage,
    unhealthy: (_agent, model) => (model === 'opus' ? 'returned 404' : undefined),
  });
  assert.deepEqual([l.agent, l.model, l.tier], ['claude', 'sonnet', 'standard']);
  assert.ok(l.reasons.some(line => line.includes('fell back')));
});

test('an agent that is not installed or signed in is skipped', () => {
  const s = chooseModel({ size: small, config: CONFIG, available: { claude: true, codex: true, opencode: false }, usage: unknownUsage });
  assert.equal(s.agent, 'claude');
  assert.ok(s.skipped.some(line => line.includes('opencode') && line.includes('not ready')));
});

test('an unhealthy model is skipped', () => {
  const s = chooseModel({
    size: small, config: CONFIG, available: { claude: true, codex: true, opencode: false }, usage: unknownUsage,
    unhealthy: (agent, model) => (model === 'haiku' ? 'returned 404' : undefined),
  });
  assert.deepEqual([s.agent, s.model], ['codex', 'gpt-6-luna']);
});

test('a small task never falls back to the strongest tier', () => {
  assert.throws(
    () => chooseModel({ size: small, config: CONFIG, available: { claude: false, codex: true, opencode: false }, usage: usage({ codex: 0.01 }) }),
    /No model .* --agent/,
  );
});

test('naming an agent limits the choice to that agent', () => {
  const s = chooseModel({ size: small, config: CONFIG, available: ALL, usage: unknownUsage, agent: 'claude' });
  assert.deepEqual([s.agent, s.model], ['claude', 'haiku']);
  assert.ok(s.reasons.some(line => line.includes('you chose Claude Code')));
});

test('naming a model uses it as given, and finds its agent', () => {
  const s = chooseModel({ size: small, config: CONFIG, available: ALL, usage: unknownUsage, model: 'opus' });
  assert.deepEqual([s.agent, s.model, s.tier], ['claude', 'opus', 'strong']);
  assert.ok(s.reasons.some(line => line.includes('you chose the model')));
});

test('a model that is not in the list needs its agent named', () => {
  assert.throws(() => chooseModel({ size: small, config: CONFIG, available: ALL, usage: unknownUsage, model: 'mystery' }), /--agent/);
  const s = chooseModel({ size: small, config: CONFIG, available: ALL, usage: unknownUsage, model: 'mystery', agent: 'codex' });
  assert.deepEqual([s.agent, s.model], ['codex', 'mystery']);
});

test('the one-line description names the model, the size and the reason', () => {
  const line = describeChoice(chooseModel({ size: small, config: CONFIG, available: ALL, usage: unknownUsage }));
  assert.match(line, /^Using OpenCode with opencode\/free-small \(small tier\) for a size S task: /);
  assert.ok(!line.includes('\n'));
});

// ---- `acp run` ----

const ok = (stdout: string): CommandResult => ({ code: 0, stdout, stderr: '', missing: false });
const missing: CommandResult = { code: null, stdout: '', stderr: '', missing: true };
function tools(ready: string[]): { run: CommandRunner; calls: string[] } {
  const calls: string[] = [];
  const table: Record<string, CommandResult> = {
    'claude --version': ok('2.1.190 (Claude Code)'),
    'claude auth status': ok(JSON.stringify({ loggedIn: true, subscriptionType: 'pro' })),
    'codex --version': ok('codex-cli 0.160.0'),
    'codex login status': ok('Logged in using ChatGPT'),
    'opencode --version': ok('1.19.6'),
    'opencode auth list': ok('●  Z.AI api\n'),
  };
  const run: CommandRunner = async (binary, args) => {
    calls.push(`${binary} ${args.join(' ')}`);
    if (!ready.includes(binary)) return missing;
    return table[`${binary} ${args.join(' ')}`] ?? missing;
  };
  return { run, calls };
}
function projectWith(config: RoutingConfig) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-routing-'));
  fs.mkdirSync(path.join(root, '.acp'));
  fs.writeFileSync(path.join(root, '.acp', 'routing.json'), JSON.stringify(config));
  return { root, worktreeDir: path.join(root, 'wt'), dataDir: path.join(root, 'data') };
}

test('acp run --why shows the decision and runs nothing', async () => {
  const where = projectWith(CONFIG);
  const { run, calls } = tools(['claude', 'codex']);
  const result = await runAgentsCommand('agents:run', ['--why', 'fix the typo in the README'], where, { run });
  assert.equal(result.exitCode, 0);
  assert.match(result.output, /^Using Claude Code with haiku \(small tier\) for a size S task/);
  assert.match(result.output, /Nothing was run/);
  // Only the readiness checks ran: no agent was started.
  assert.ok(calls.every(call => / (--version|version|auth status|login status|auth list|whoami|models --verbose)$/.test(call)), calls.join('\n'));
});

test('acp run --why for a large task picks the strong tier', async () => {
  const where = projectWith(CONFIG);
  const { run } = tools(['claude', 'codex']);
  const result = await runAgentsCommand('agents:run', ['--why', '--edit', 'redesign the architecture of the task queue'], where, { run });
  assert.match(result.output, /\(strong tier\) for a size L task/);
});

test('acp run still takes the agent as its first word', async () => {
  const where = projectWith(CONFIG);
  const { run } = tools(['claude', 'codex']);
  const result = await runAgentsCommand('agents:run', ['codex', '--why', 'fix the typo in the README'], where, { run });
  assert.match(result.output, /^Using Codex with gpt-6-luna \(small tier\)/);
});

test('acp run --size overrides the estimate', async () => {
  const where = projectWith(CONFIG);
  const { run } = tools(['claude', 'codex']);
  const result = await runAgentsCommand('agents:run', ['--why', '--size', 'L', 'fix the typo'], where, { run });
  assert.match(result.output, /\(strong tier\) for a size L task: you set the size to L/);
});

test('acp run rejects a size that is not S, M or L', async () => {
  const where = projectWith(CONFIG);
  const { run } = tools(['claude']);
  const result = await runAgentsCommand('agents:run', ['--size', 'XL', 'fix the typo'], where, { run });
  assert.equal(result.exitCode, 1);
  assert.match(result.output, /--size/);
});

// ---- Only agents that `runAgent` will start ----

const MIXED: RoutingConfig = {
  ...CONFIG,
  models: [
    { agent: 'grok', model: 'grok-small', tier: 'small' },
    { agent: 'amp', model: 'amp-small', tier: 'small' },
    { agent: 'claude', model: 'haiku', tier: 'small' },
  ],
};
const MIXED_READY: Available = { grok: true, amp: true, claude: true };

test('a question is not routed to an agent with no read-only mode', () => {
  const s = chooseModel({ size: small, config: MIXED, available: MIXED_READY, usage: unknownUsage, mode: 'ask' });
  assert.deepEqual([s.agent, s.model], ['claude', 'haiku']);
  assert.ok(s.skipped.some(line => line.startsWith('amp/amp-small') && line.includes('read-only')), s.skipped.join('\n'));
});

test('an edit may be routed to an agent with no read-only mode', () => {
  const s = chooseModel({ size: small, config: MIXED, available: MIXED_READY, usage: unknownUsage, mode: 'edit' });
  assert.deepEqual([s.agent, s.model], ['amp', 'amp-small']);
});

test('an agent acp cannot start is never routed to, whatever the mode', () => {
  for (const mode of ['ask', 'edit'] as const) {
    const s = chooseModel({ size: small, config: MIXED, available: MIXED_READY, usage: unknownUsage, mode });
    assert.notEqual(s.agent, 'grok');
    assert.ok(s.skipped.some(line => line.startsWith('grok/grok-small') && line.includes('cannot start')), s.skipped.join('\n'));
  }
});

test('acp run --why for a question skips a ready agent with no read-only mode', async () => {
  const where = projectWith(MIXED);
  const { run } = tools(['claude']);
  const ampReady: CommandRunner = async (binary, args, options) => (binary === 'amp' && args.join(' ') === 'version' ? ok('amp 1.0.0') : run(binary, args, options));
  const result = await runAgentsCommand('agents:run', ['--why', 'what does resolveMemory return?'], where, { run: ampReady });
  assert.equal(result.exitCode, 0, result.output);
  assert.match(result.output, /^Using Claude Code with haiku \(small tier\)/);
  assert.match(result.output, /amp\/amp-small: .*read-only/);
});

// ---- The agent's own default model still respects plan room ----

test('a named agent with no listed model is not used when its plan is low', () => {
  const none: RoutingConfig = { ...CONFIG, models: [] };
  assert.throws(
    () => chooseModel({ size: small, config: none, available: ALL, usage: usage({ claude: 0.05 }), agent: 'claude' }),
    /No model .*\n.*the plan has 5% left/,
  );
  const s = chooseModel({ size: small, config: none, available: ALL, usage: usage({ claude: 0.6 }), agent: 'claude' });
  assert.deepEqual([s.agent, s.model], ['claude', undefined]);
});

test('a named model is still used as given, even on a low plan', () => {
  const s = chooseModel({ size: small, config: CONFIG, available: ALL, usage: usage({ claude: 0.01 }), model: 'opus' });
  assert.deepEqual([s.agent, s.model], ['claude', 'opus']);
});

// ---- "free" must be true or false ----

test('a "free" value that is not true or false is refused', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-routing-'));
  fs.mkdirSync(path.join(root, '.acp'));
  const write = (free: unknown) => fs.writeFileSync(path.join(root, '.acp', 'routing.json'), JSON.stringify({ models: [{ agent: 'claude', model: 'opus', tier: 'strong', free }] }));
  write('false');
  assert.throws(() => loadRouting(root), /models\[0\]\.free must be true or false/);
  for (const free of [true, false]) {
    write(free);
    assert.equal(loadRouting(root).models[0].free, free);
  }
});

test('one routing decision reads each plan once, so admission, order and reason agree', () => {
  // A refresh can land between reads; a source that drops on every read shows
  // whether the decision mixed readings.
  const reads: Record<string, number> = {};
  const falling: UsageSource = { remainingCapacity: agent => { reads[agent] = (reads[agent] ?? 0) + 1; return agent === 'codex' ? 0.9 - 0.3 * (reads[agent] - 1) : 0.5; } };
  const l = chooseModel({ size: large, config: CONFIG, available: { claude: true, codex: true, opencode: false }, usage: falling });
  assert.deepEqual(reads, { claude: 1, codex: 1 });
  assert.deepEqual([l.agent, l.model], ['codex', 'gpt-6-astra']);
  assert.ok(l.reasons.includes('the plan has 90% left'), l.reasons.join('; '));
});
