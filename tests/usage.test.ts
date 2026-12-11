import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveCommand } from '../src/cli/command.js';
import { capacityFrom, claudeStatusLineReadings, codexLogReadings, codexReadings, windowName, type UsageReading } from '../src/usage/readings.js';
import { UsageLedger, openExisting, urlPathSupported } from '../src/usage/ledger.js';
import { probeCodex, readCodexLog, rpcSession, type RpcSession } from '../src/usage/probes.js';
import { refreshUsage, remainingCapacity, usageReport } from '../src/usage/service.js';
import { runUsageCommand } from '../src/usage/cli.js';
import { AGENTS } from '../src/providers/registry.js';

/** Resolves once the server listens; a listen error fails the test instead of passing it. */
function listening(server: import('node:net').Server): Promise<void> {
  return new Promise((resolve, reject) => { server.once('listening', () => resolve()); server.once('error', reject); });
}

// Real readings, copied from the tools on a maintainer's computer. Account
// ids in them were replaced: the point of several tests is that ACP drops them.
const NOW = new Date('2026-12-03T08:05:00.000Z');
const FIVE_HOURS_RESET = 1796303055; // 2026-12-03T13:04:15Z
const WEEK_RESET = 1796889855; // 2026-12-10T08:04:15Z

/** `account/rateLimits/read` from `codex app-server`, codex-cli 0.160.0. */
const CODEX_APP_SERVER = {
  ordinaryUsageAllowed: true,
  rateLimits: {
    limitId: 'codex', limitName: null, normalModelSlug: null,
    primary: { usedPercent: 2, windowDurationMins: 300, resetsAt: FIVE_HOURS_RESET },
    secondary: { usedPercent: 0, windowDurationMins: 10080, resetsAt: WEEK_RESET },
    credits: { hasCredits: false, unlimited: false, balance: '0' },
    individualLimit: null, spendControlReached: false, planType: 'plus', rateLimitReachedType: null,
  },
  accountId: 'ACCOUNT-ID-THAT-MUST-NOT-BE-KEPT',
  rateLimitUpsell: null,
};

/** One `token_count` line from a Codex session log, codex-cli 0.160.0. */
const CODEX_LOG_LINE = JSON.stringify({
  timestamp: '2026-12-02T08:45:34.444Z', ordinal: 1637, type: 'event_msg',
  payload: {
    type: 'token_count',
    info: { total_token_usage: { input_tokens: 38560036, output_tokens: 138469, total_tokens: 38698505 } },
    rate_limits: {
      limit_id: 'codex', limit_name: null,
      primary: { used_percent: 9.0, window_minutes: 300, resets_at: 1796218387 },
      secondary: { used_percent: 1.0, window_minutes: 10080, resets_at: 1796805187 },
      credits: { has_credits: false, unlimited: false, balance: '0' },
      plan_type: 'plus', rate_limit_reached_type: null,
    },
  },
});

/** The documented status-line input of Claude Code (code.claude.com/docs/en/statusline). */
const CLAUDE_STATUS_LINE = {
  model: { id: 'claude-x', display_name: 'X' },
  cost: { total_cost_usd: 0.01 },
  rate_limits: {
    five_hour: { used_percentage: 23.5, resets_at: FIVE_HOURS_RESET },
    seven_day: { used_percentage: 41.2, resets_at: WEEK_RESET },
  },
};

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'acp-usage-'));

/** Stands in for `codex app-server`: answers each request the way 0.160.0 does. */
function fakeAppServer(answer: unknown | Error): { rpc: RpcSession; calls: Array<{ binary: string; args: string[]; methods: string[] }> } {
  const calls: Array<{ binary: string; args: string[]; methods: string[] }> = [];
  const rpc: RpcSession = async (binary, args, requests) => {
    calls.push({ binary, args, methods: requests.map(request => String((request as { method: string }).method)) });
    if (answer instanceof Error) throw answer;
    return [{ id: 1, result: { userAgent: 'x' } }, { id: 2, result: answer }];
  };
  return { rpc, calls };
}

// ---- Reading what each agent reports ----

test('windows are named the way people say them', () => {
  assert.equal(windowName(300), '5h');
  assert.equal(windowName(10080), 'week');
  assert.equal(windowName(1440), 'day');
  assert.equal(windowName(90), '90m');
});

test('Codex app server readings become a 5-hour and a weekly window, reported by Codex', () => {
  const readings = codexReadings(CODEX_APP_SERVER, NOW, 'Codex app server');
  assert.deepEqual(readings.map(r => [r.window, r.windowMinutes, r.used, r.limit, r.unit, r.resetsAt, r.source]), [
    ['5h', 300, 2, 100, 'percent', '2026-12-03T13:04:15.000Z', 'reported'],
    ['week', 10080, 0, 100, 'percent', '2026-12-10T08:04:15.000Z', 'reported'],
  ]);
  assert.equal(readings[0].agentId, 'codex');
  assert.equal(readings[0].plan, 'plus');
  assert.equal(readings[0].checkedAt, NOW.toISOString());
  assert.doesNotMatch(JSON.stringify(readings), /ACCOUNT-ID/);
});

test('a Codex session log line gives the same windows, dated when Codex wrote it', () => {
  const readings = codexLogReadings(CODEX_LOG_LINE);
  assert.deepEqual(readings.map(r => [r.window, r.used, r.checkedAt]), [
    ['5h', 9, '2026-12-02T08:45:34.444Z'],
    ['week', 1, '2026-12-02T08:45:34.444Z'],
  ]);
  assert.match(readings[0].from, /session log/);
});

test('lines without rate limits give no readings', () => {
  assert.deepEqual(codexLogReadings('{"type":"session_meta","payload":{"id":"x"}}'), []);
  assert.deepEqual(codexLogReadings('not json'), []);
  assert.deepEqual(codexReadings({ rateLimits: null }, NOW, 'x'), []);
});

test('the Claude Code status line gives its 5-hour and 7-day windows', () => {
  const readings = claudeStatusLineReadings(CLAUDE_STATUS_LINE, NOW);
  assert.deepEqual(readings.map(r => [r.agentId, r.window, r.used, r.resetsAt, r.source]), [
    ['claude', '5h', 23.5, '2026-12-03T13:04:15.000Z', 'reported'],
    ['claude', 'week', 41.2, '2026-12-10T08:04:15.000Z', 'reported'],
  ]);
});

test('a status line before the first answer, or without a plan, gives nothing', () => {
  assert.deepEqual(claudeStatusLineReadings({ model: {} }, NOW), []);
  assert.deepEqual(claudeStatusLineReadings({ rate_limits: { five_hour: { used_percentage: 5, resets_at: FIVE_HOURS_RESET } } }, NOW).map(r => r.window), ['5h']);
});

// ---- Capacity for the planner ----

const reading = (overrides: Partial<UsageReading>): UsageReading => ({
  agentId: 'codex', window: '5h', windowMinutes: 300, used: 0, limit: 100, unit: 'percent', source: 'reported',
  from: 'test', checkedAt: NOW.toISOString(), resetsAt: '2026-12-03T12:00:00.000Z', ...overrides,
});

test('capacity is what is left of the fullest window', () => {
  const capacity = capacityFrom('codex', [reading({ used: 20 }), reading({ window: 'week', windowMinutes: 10080, used: 70, resetsAt: '2026-12-09T00:00:00.000Z' })], NOW);
  assert.deepEqual([capacity.remainingPercent, capacity.window, capacity.source], [30, 'week', 'reported']);
});

test('a window whose reset time has passed is not counted as free: ACP has not seen the new window', () => {
  // The plan may have been used up again outside ACP since the reset.
  const expired = reading({ used: 95, resetsAt: '2026-12-03T08:00:00.000Z' });
  assert.deepEqual(capacityFrom('codex', [expired], NOW), { agentId: 'codex', remainingPercent: null, source: 'none' });
  // A window that has not reset yet still counts.
  const week = reading({ window: 'week', windowMinutes: 10080, used: 40, resetsAt: '2026-12-09T00:00:00.000Z' });
  assert.deepEqual([capacityFrom('codex', [expired, week], NOW).remainingPercent, capacityFrom('codex', [expired, week], NOW).window], [60, 'week']);
});

test('without a reading from the agent, capacity is unknown, never guessed', () => {
  assert.deepEqual(capacityFrom('opencode', [], NOW), { agentId: 'opencode', remainingPercent: null, source: 'none' });
});

// ---- Stored snapshots ----

test('the ledger keeps snapshots in ACP storage and returns the latest per window', () => {
  const dataDir = tempDir();
  const ledger = new UsageLedger(dataDir, () => NOW);
  ledger.save([reading({ used: 10, checkedAt: '2026-12-03T07:00:00.000Z' })]);
  ledger.save([reading({ used: 15, checkedAt: '2026-12-03T08:00:00.000Z' }), reading({ window: 'week', windowMinutes: 10080, used: 3 })]);
  assert.deepEqual(ledger.latest('codex').map(r => [r.window, r.used]), [['5h', 15], ['week', 3]]);
  assert.equal(ledger.history('codex', '5h').length, 2);
  ledger.close();
  assert.ok(fs.existsSync(path.join(dataDir, 'acp.sqlite')), 'the same database file as the rest of ACP');
});

test('the ledger uses the clock it is given, so these tests do not depend on today', () => {
  const dataDir = tempDir();
  new UsageLedger(dataDir, () => NOW).save([reading({})]);
  assert.equal(new UsageLedger(dataDir, () => NOW).latest('codex').length, 1);
  assert.equal(new UsageLedger(dataDir, () => new Date('2027-06-01T00:00:00.000Z')).latest('codex').length, 0);
});

test('readings older than a month are not returned, even when nothing new is saved', () => {
  const dataDir = tempDir();
  const old = new Date(NOW.getTime() - 31 * 86_400_000).toISOString();
  const ledger = new UsageLedger(dataDir, () => NOW);
  ledger.save([reading({ checkedAt: old }), reading({ window: 'week', windowMinutes: 10080, checkedAt: old })]);
  ledger.save([reading({ window: 'week', windowMinutes: 10080, used: 3 })]);
  assert.deepEqual(ledger.latest('codex').map(r => [r.window, r.used]), [['week', 3]]);
  assert.deepEqual(ledger.history('codex', '5h'), []);
  ledger.close();
  // A later read alone, with no save, also leaves the old reading out.
  const later = new UsageLedger(dataDir, () => new Date(NOW.getTime() + 31 * 86_400_000));
  assert.deepEqual(later.latest('codex'), []);
  later.close();
});

test('the same observation is stored once, however often it is saved', () => {
  const dataDir = tempDir();
  const ledger = new UsageLedger(dataDir, () => NOW);
  const seen = reading({ checkedAt: '2026-12-03T07:00:00.000Z' });
  ledger.save([seen]);
  ledger.save([reading({ checkedAt: '2026-12-03T08:00:00.000Z', used: 5 })]);
  ledger.save([seen]);
  ledger.save([seen]);
  assert.equal(ledger.history('codex', '5h').length, 2);
  ledger.close();
});

// ---- Probing the real tools ----

test('Codex is asked through its own app server, kept open until it answers', async () => {
  const { rpc, calls } = fakeAppServer(CODEX_APP_SERVER);
  const readings = await probeCodex({ rpc, now: () => NOW });
  assert.deepEqual(calls, [{ binary: 'codex', args: ['app-server'], methods: ['initialize', 'initialized', 'account/rateLimits/read'] }]);
  assert.deepEqual(readings.map(r => [r.window, r.used]), [['5h', 2], ['week', 0]]);
  assert.match(readings[0].from, /app server/);
});

test('when the app server cannot answer, the probe gives nothing instead of failing', async () => {
  assert.deepEqual(await probeCodex({ rpc: fakeAppServer(new Error('spawn codex ENOENT')).rpc, now: () => NOW }), []);
  assert.deepEqual(await probeCodex({ rpc: fakeAppServer({ error: 'x' }).rpc, now: () => NOW }), []);
});

test('the newest Codex session log with rate limits is read, and only its rate limits', () => {
  const home = tempDir();
  const older = path.join(home, 'sessions/2026/12/01');
  const newer = path.join(home, 'sessions/2026/12/02');
  fs.mkdirSync(older, { recursive: true });
  fs.mkdirSync(newer, { recursive: true });
  fs.writeFileSync(path.join(older, 'rollout-2026-12-01T10-00-00-a.jsonl'), CODEX_LOG_LINE.replace('"used_percent":9', '"used_percent":50') + '\n');
  fs.writeFileSync(path.join(newer, 'rollout-2026-12-02T08-00-00-b.jsonl'), [
    JSON.stringify({ type: 'session_meta', payload: { creator_account_id: 'ACCOUNT-ID-THAT-MUST-NOT-BE-KEPT' } }),
    CODEX_LOG_LINE.replace('"used_percent":9', '"used_percent":4'),
    CODEX_LOG_LINE,
    '',
  ].join('\n'));
  const readings = readCodexLog(home);
  assert.deepEqual(readings.map(r => [r.window, r.used]), [['5h', 9], ['week', 1]]);
  assert.doesNotMatch(JSON.stringify(readings), /ACCOUNT-ID/);
  assert.deepEqual(readCodexLog(path.join(home, 'missing')), []);
});

// ---- The report, capacity for routing, and the command ----

test('refresh stores what Codex reports; agents that report nothing have no readings and no guess', async () => {
  const dataDir = tempDir();
  await refreshUsage({ dataDir, codexHome: tempDir() }, { rpc: fakeAppServer(CODEX_APP_SERVER).rpc, now: () => NOW });
  const report = usageReport({ dataDir, now: NOW });
  const byId = Object.fromEntries(report.agents.map(agent => [agent.id, agent]));
  // Every registered agent is listed, in registry order, whether or not it reports.
  assert.deepEqual(report.agents.map(agent => agent.id), AGENTS.map(agent => agent.id));
  for (const agent of AGENTS.filter(agent => agent.id !== 'codex')) {
    assert.deepEqual(byId[agent.id].readings, [], agent.id);
    assert.deepEqual(byId[agent.id].capacity, { agentId: agent.id, remainingPercent: null, source: 'none' }, agent.id);
  }
  assert.deepEqual(byId.codex.readings.map(r => [r.window, r.source]), [['5h', 'reported'], ['week', 'reported']]);
  assert.equal(byId.codex.capacity.remainingPercent, 98);
  assert.deepEqual(byId.opencode.readings, []);
  assert.deepEqual(byId.opencode.capacity, { agentId: 'opencode', remainingPercent: null, source: 'none' });
});

test('an unreadable session log is skipped and the next one is used', () => {
  const home = tempDir();
  const day = path.join(home, 'sessions/2026/12/02');
  fs.mkdirSync(day, { recursive: true });
  fs.writeFileSync(path.join(day, 'rollout-a.jsonl'), CODEX_LOG_LINE + '\n');
  // Listed first (newest name) but gone by the time it is opened.
  fs.symlinkSync(path.join(day, 'missing'), path.join(day, 'rollout-z.jsonl'));
  assert.deepEqual(readCodexLog(home).map(r => [r.window, r.used]), [['5h', 9], ['week', 1]]);
});

test('a fallback log reading older than the latest live one is not stored again', async () => {
  const dataDir = tempDir();
  const codexHome = tempDir();
  fs.mkdirSync(path.join(codexHome, 'sessions/2026/12/02'), { recursive: true });
  fs.writeFileSync(path.join(codexHome, 'sessions/2026/12/02/rollout-x.jsonl'), CODEX_LOG_LINE + '\n');
  const failing = { rpc: fakeAppServer(new Error('no')).rpc, now: () => NOW };
  await refreshUsage({ dataDir, codexHome }, failing);
  await refreshUsage({ dataDir, codexHome }, { rpc: fakeAppServer(CODEX_APP_SERVER).rpc, now: () => NOW });
  await refreshUsage({ dataDir, codexHome }, failing);
  await refreshUsage({ dataDir, codexHome }, failing);
  assert.equal(new UsageLedger(dataDir, () => NOW).history('codex', '5h').length, 2);
});

test('when the app server fails, refresh falls back to the Codex session log', async () => {
  const dataDir = tempDir();
  const codexHome = tempDir();
  fs.mkdirSync(path.join(codexHome, 'sessions/2026/12/02'), { recursive: true });
  fs.writeFileSync(path.join(codexHome, 'sessions/2026/12/02/rollout-x.jsonl'), CODEX_LOG_LINE + '\n');
  await refreshUsage({ dataDir, codexHome }, { rpc: fakeAppServer(new Error('no')).rpc, now: () => NOW });
  assert.deepEqual(new UsageLedger(dataDir, () => NOW).latest('codex').map(r => [r.window, r.used]), [['5h', 9], ['week', 1]]);
});

test('remainingCapacity reads stored snapshots without starting any tool', async () => {
  const dataDir = tempDir();
  await refreshUsage({ dataDir, codexHome: tempDir() }, { rpc: fakeAppServer(CODEX_APP_SERVER).rpc, now: () => NOW });
  assert.deepEqual(remainingCapacity('codex', { dataDir, now: NOW }), {
    agentId: 'codex', remainingPercent: 98, window: '5h', resetsAt: '2026-12-03T13:04:15.000Z', source: 'reported', checkedAt: NOW.toISOString(),
  });
  assert.equal(remainingCapacity('claude', { dataDir, now: NOW }).source, 'none');
});

test('`acp usage` is one word', () => {
  assert.deepEqual(resolveCommand(['usage']), { command: 'usage:show', args: [] });
  assert.deepEqual(resolveCommand(['usage', '--json']), { command: 'usage:show', args: ['--json'] });
});

test('acp usage prints a plain table with the source of each number', async () => {
  const dataDir = tempDir();
  const result = await runUsageCommand('usage:show', [], { dataDir, codexHome: tempDir() }, { rpc: fakeAppServer(CODEX_APP_SERVER).rpc, now: () => NOW });
  assert.equal(result.exitCode, 0);
  const lines = result.output.split('\n');
  assert.match(lines[0], /^AGENT\s+WINDOW\s+USED\s+LEFT\s+RESETS\s+SOURCE$/);
  assert.match(result.output, /^Codex\s+5h\s+2%\s+98%\s+in 4h 59m\s+reported by Codex/m);
  assert.match(result.output, /^Codex\s+week\s+0%\s+100%\s+in 6d 23h\s+reported by Codex/m);
  assert.match(result.output, /^Claude Code\s+-\s+-\s+-\s+-\s+no reading yet/m);
  assert.match(result.output, /^OpenCode\s+-\s+-\s+-\s+-\s+OpenCode does not report plan limits/m);
  // Agents with no reading of their own say so plainly instead of failing or guessing.
  for (const agent of AGENTS.filter(agent => !['claude', 'codex', 'opencode'].includes(agent.id))) {
    assert.match(result.output, new RegExp(`^${agent.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+-\\s+-\\s+-\\s+-\\s+not reported$`, 'm'), agent.id);
  }
  assert.doesNotMatch(result.output, /runs?\b.*ACP|estimat/i, 'nothing ACP counted itself is shown as usage');
});

test('acp usage --json gives the planner the same data', async () => {
  const dataDir = tempDir();
  const result = await runUsageCommand('usage:show', ['--json'], { dataDir, codexHome: tempDir() }, { rpc: fakeAppServer(CODEX_APP_SERVER).rpc, now: () => NOW });
  const report = JSON.parse(result.output);
  assert.equal(report.agents.find((agent: { id: string }) => agent.id === 'codex').capacity.remainingPercent, 98);
});

test('acp usage --cached starts no tool', async () => {
  const { rpc, calls } = fakeAppServer(CODEX_APP_SERVER);
  await runUsageCommand('usage:show', ['--cached'], { dataDir: tempDir(), codexHome: tempDir() }, { rpc, now: () => NOW });
  assert.equal(calls.length, 0);
});

test('acp usage --statusline stores Claude Code readings and prints a short line', async () => {
  const dataDir = tempDir();
  const result = await runUsageCommand('usage:show', ['--statusline'], { dataDir }, { rpc: fakeAppServer(new Error('unused')).rpc, now: () => NOW, stdin: async () => JSON.stringify(CLAUDE_STATUS_LINE) });
  assert.equal(result.exitCode, 0);
  assert.equal(result.output, 'Claude 5h 24% · week 41%');
  assert.deepEqual(new UsageLedger(dataDir, () => NOW).latest('claude').map(r => [r.window, r.used, r.source]), [['5h', 23.5, 'reported'], ['week', 41.2, 'reported']]);
});

test('acp usage --statusline still prints when the readings cannot be stored', async () => {
  const notADir = path.join(tempDir(), 'file');
  fs.writeFileSync(notADir, '');
  const result = await runUsageCommand('usage:show', ['--statusline'], { dataDir: notADir }, { rpc: fakeAppServer(new Error('unused')).rpc, now: () => NOW, stdin: async () => JSON.stringify(CLAUDE_STATUS_LINE) });
  assert.deepEqual(result, { output: 'Claude 5h 24% · week 41%', exitCode: 0 });
});

test('acp usage --statusline with no plan reading prints nothing and stores nothing', async () => {
  const dataDir = tempDir();
  const result = await runUsageCommand('usage:show', ['--statusline'], { dataDir }, { rpc: fakeAppServer(new Error('unused')).rpc, now: () => NOW, stdin: async () => '{"model":{}}' });
  assert.deepEqual(result, { output: '', exitCode: 0 });
  assert.deepEqual(new UsageLedger(dataDir, () => NOW).latest('claude'), []);
});

test('until Claude Code has reported, the table says how to get its real numbers', async () => {
  const dataDir = tempDir();
  const before = await runUsageCommand('usage:show', ['--cached'], { dataDir }, { rpc: fakeAppServer(new Error('unused')).rpc, now: () => NOW });
  assert.match(before.output, /set Claude Code's statusLine command to: acp usage --statusline/);
  await runUsageCommand('usage:show', ['--statusline'], { dataDir }, { rpc: fakeAppServer(new Error('unused')).rpc, now: () => NOW, stdin: async () => JSON.stringify(CLAUDE_STATUS_LINE) });
  const after = await runUsageCommand('usage:show', ['--cached'], { dataDir }, { rpc: fakeAppServer(new Error('unused')).rpc, now: () => NOW });
  assert.match(after.output, /^Claude Code\s+5h\s+24%\s+76%\s+in 4h 59m\s+reported by Claude Code \(Claude Code status line\)/m);
  assert.doesNotMatch(after.output, /statusLine command/);
});

test('the server gives the same report at /api/usage, from stored readings', async () => {
  const { startUi } = await import('../src/cli/ui.js');
  const dataDir = tempDir();
  await runUsageCommand('usage:show', ['--statusline'], { dataDir }, { rpc: fakeAppServer(new Error('unused')).rpc, now: () => new Date(), stdin: async () => JSON.stringify(CLAUDE_STATUS_LINE) });
  const server = startUi({ config: { dataDir }, store: {} } as never, 0, '127.0.0.1', {ACP_API_TOKEN:'usage-test-instance-token'});
  await listening(server);
  try {
    const { port } = server.address() as { port: number };
    const report = await (await fetch(`http://127.0.0.1:${port}/api/usage`,{headers:{authorization:'Bearer usage-test-instance-token'}})).json() as { agents: Array<{ id: string; readings: Array<{ used: number; source: string }> }> };
    assert.deepEqual(report.agents.map(agent => agent.id), AGENTS.map(agent => agent.id));
    assert.deepEqual(report.agents[0].readings.map(r => [r.used, r.source]), [[23.5, 'reported'], [41.2, 'reported']]);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('routing gets the stored readings as a share from 0 to 1, or nothing when unknown', async () => {
  const { storedUsage } = await import('../src/usage/service.js');
  const dataDir = tempDir();
  await refreshUsage({ dataDir, codexHome: tempDir() }, { rpc: fakeAppServer(CODEX_APP_SERVER).rpc, now: () => NOW });
  const usage = storedUsage(dataDir, () => NOW);
  assert.equal(usage.remainingCapacity('codex'), 0.98);
  assert.equal(usage.remainingCapacity('opencode'), undefined);
  // A data folder that cannot be opened is "not known", never a crash in the middle of routing.
  assert.equal(storedUsage(path.join(dataDir, 'acp.sqlite', 'no'), () => NOW).remainingCapacity('codex'), undefined);
});

// ---- Review follow-ups ----

test('a Codex log line with a date that cannot be read gives no reading instead of failing', () => {
  const line = (timestamp: unknown, resetsAt: unknown) => JSON.stringify({ timestamp, type: 'event_msg', payload: { type: 'token_count', rate_limits: { primary: { used_percent: 5, window_minutes: 300, resets_at: resetsAt } } } });
  assert.deepEqual(codexLogReadings(line('not a date', FIVE_HOURS_RESET)), []);
  // A reset time too far out for a date keeps the reading, without the reset time.
  const [far] = codexLogReadings(line('2026-12-02T08:45:34.444Z', 1e15));
  assert.equal(far.used, 5);
  assert.equal(far.resetsAt, undefined);
});

test('a bad line at the end of the newest Codex log does not hide the good readings before it', async () => {
  const codexHome = tempDir();
  const day = path.join(codexHome, 'sessions', '2026', '12', '02');
  fs.mkdirSync(day, { recursive: true });
  const bad = JSON.stringify({ timestamp: 'not a date', type: 'event_msg', payload: { type: 'token_count', rate_limits: { primary: { used_percent: 1, window_minutes: 300, resets_at: FIVE_HOURS_RESET } } } });
  fs.writeFileSync(path.join(day, 'rollout-x.jsonl'), `${CODEX_LOG_LINE}\n${bad}\n`);
  const readings = await refreshUsage({ dataDir: tempDir(), codexHome }, { rpc: fakeAppServer(new Error('no app server')).rpc, now: () => NOW });
  assert.ok(readings.length > 0);
});

test('reading the usage report writes nothing to the database', () => {
  const dataDir = tempDir();
  const old = new Date(NOW.getTime() - 31 * 86_400_000).toISOString();
  const ledger = new UsageLedger(dataDir, () => new Date(old));
  ledger.save([reading({ checkedAt: old })]);
  ledger.close();
  usageReport({ dataDir, now: NOW });
  remainingCapacity('codex', { dataDir, now: NOW });
  // The old row is past the kept month but still on disk: only a save prunes.
  const rows = new UsageLedger(dataDir, () => new Date(old)).history('codex', '5h');
  assert.equal(rows.length, 1);
});

test('the usage ledger waits for a lock held by another connection instead of failing at once', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const dataDir = tempDir();
  new UsageLedger(dataDir, () => NOW).close();
  const other = new DatabaseSync(path.join(dataDir, 'acp.sqlite'));
  const ledger = new UsageLedger(dataDir, () => NOW);
  const timeout = (ledger as unknown as { db: InstanceType<typeof DatabaseSync> }).db.prepare('PRAGMA busy_timeout').get() as Record<string, number>;
  assert.ok(Object.values(timeout)[0] >= 1000);
  ledger.close();
  other.close();
});

test('the refresh route sits behind the same write guard as every other POST', async () => {
  const { startUi } = await import('../src/cli/ui.js');
  const dataDir = tempDir();
  const server = startUi({ config: { dataDir }, store: {} } as never, 0, '127.0.0.1', {ACP_API_TOKEN:'usage-test-instance-token'});
  await listening(server);
  try {
    const { port } = server.address() as { port: number };
    // A cross-site form cannot ask for a refresh.
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/usage/refresh`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' })).status, 415);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/usage/refresh`, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://evil.example' }, body: '{}' })).status, 403);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('GET /api/usage?refresh=1 neither asks Codex nor saves a reading', async () => {
  const { startUi } = await import('../src/cli/ui.js');
  const dataDir = tempDir();
  // A Codex log the old refresh would have read and saved. No codex on PATH,
  // so the old code would fall back to this log rather than start a real tool.
  const codexHome = tempDir();
  const day = path.join(codexHome, 'sessions', '2026', '12', '02');
  fs.mkdirSync(day, { recursive: true });
  // Written now, so the old refresh (which uses the real clock) would keep it
  // inside the retention month whatever day this runs.
  const fresh = JSON.stringify({ ...JSON.parse(CODEX_LOG_LINE), timestamp: new Date().toISOString() });
  fs.writeFileSync(path.join(day, 'rollout-x.jsonl'), `${fresh}\n`);
  const saved = { CODEX_HOME: process.env.CODEX_HOME, PATH: process.env.PATH };
  process.env.CODEX_HOME = codexHome;
  process.env.PATH = tempDir();
  const server = startUi({ config: { dataDir }, store: {} } as never, 0, '127.0.0.1', {ACP_API_TOKEN:'usage-test-instance-token'});
  try {
    await listening(server);
    const { port } = server.address() as { port: number };
    const response = await fetch(`http://127.0.0.1:${port}/api/usage?refresh=1`,{headers:{authorization:'Bearer usage-test-instance-token'}});
    assert.equal(response.status, 200);
    const report = await response.json() as { agents: Array<{ id: string; readings: unknown[] }> };
    assert.deepEqual(report.agents.find(agent => agent.id === 'codex')?.readings, []);
    assert.deepEqual(new UsageLedger(dataDir, () => new Date()).latest('codex'), []);
  } finally {
    process.env.PATH = saved.PATH;
    if (saved.CODEX_HOME === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = saved.CODEX_HOME;
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('a usage report on a new data folder creates no database and no table', () => {
  const dataDir = tempDir();
  const report = usageReport({ dataDir, now: NOW });
  assert.ok(report.agents.every(agent => agent.readings.length === 0));
  assert.equal(remainingCapacity('codex', { dataDir, now: NOW }).remainingPercent, null);
  assert.equal(fs.existsSync(path.join(dataDir, 'acp.sqlite')), false);
});

test('a usage report on a database without the usage table leaves it without one', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const dataDir = tempDir();
  const file = path.join(dataDir, 'acp.sqlite');
  new DatabaseSync(file).exec('CREATE TABLE tasks (id TEXT)');
  assert.ok(usageReport({ dataDir, now: NOW }).agents.every(agent => agent.readings.length === 0));
  const check = new DatabaseSync(file);
  assert.equal(check.prepare("SELECT name FROM sqlite_master WHERE name='agent_usage'").get(), undefined);
  check.close();
});

test('a read-only ledger gives up on a held lock quickly instead of holding up the server', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const dataDir = tempDir();
  new UsageLedger(dataDir, () => NOW).save([reading({})]);
  const reader = new UsageLedger(dataDir, () => NOW, { mode: 'read' });
  const db = (reader as unknown as { db: InstanceType<typeof DatabaseSync> }).db;
  const timeout = Object.values(db.prepare('PRAGMA busy_timeout').get() as Record<string, number>)[0];
  assert.equal(timeout, 0, `read timeout ${timeout}`);
  assert.equal(reader.latest('codex').length, 1);
  assert.throws(() => db.exec('DELETE FROM agent_usage'), /readonly|read-only/i);
  reader.close();
});

test('the task store, which serves UI requests on one thread, gives up on a held lock quickly', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { Store } = await import('../src/storage/db.js');
  const dataDir = tempDir();
  const store = new Store(dataDir);
  const holder = new DatabaseSync(path.join(dataDir, 'acp.sqlite'));
  holder.exec('BEGIN EXCLUSIVE');
  try {
    const started = Date.now();
    assert.throws(() => store.modelHealth(), /locked|busy/i);
    const waited = Date.now() - started;
    // It waits a little (100 ms) for the lock, then fails: never seconds on
    // the request thread. The margin allows for a busy test machine.
    assert.ok(waited < 1000, `waited ${waited} ms`);
  } finally {
    holder.exec('ROLLBACK');
    holder.close();
    store.close();
  }
});

test('a refresh run from the UI server gives up on a held lock quickly', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const dataDir = tempDir();
  new UsageLedger(dataDir, () => NOW).close();
  const holder = new DatabaseSync(path.join(dataDir, 'acp.sqlite'));
  holder.exec('BEGIN EXCLUSIVE');
  try {
    const started = Date.now();
    await assert.rejects(refreshUsage({ dataDir, codexHome: tempDir(), lockWaitMs: 250 }, { rpc: fakeAppServer(CODEX_APP_SERVER).rpc, now: () => NOW }), /locked|busy/i);
    assert.ok(Date.now() - started < 2000, 'well under the 5 s writer wait');
  } finally {
    holder.exec('ROLLBACK');
    holder.close();
  }
});
// Routing asks before every run and for every --why, so its lookup must leave
// the store exactly as it found it.

test('routing reads usage without creating the data folder or the database', async () => {
  const { storedUsage } = await import('../src/usage/service.js');
  const dataDir = path.join(tempDir(), 'not-yet');
  assert.equal(storedUsage(dataDir, () => NOW).remainingCapacity('codex'), undefined);
  assert.equal(fs.existsSync(dataDir), false);
  const empty = tempDir();
  assert.equal(storedUsage(empty, () => NOW).remainingCapacity('codex'), undefined);
  assert.deepEqual(fs.readdirSync(empty), []);
});

test('routing reads usage without deleting readings or adding the usage table', async () => {
  const { storedUsage } = await import('../src/usage/service.js');
  const { DatabaseSync } = await import('node:sqlite');
  const dataDir = tempDir();
  const then = new Date(NOW.getTime() - 40 * 86_400_000);
  const ledger = new UsageLedger(dataDir, () => then);
  ledger.save([reading({ checkedAt: then.toISOString() })]);
  ledger.close();
  // Past the kept month, so not used for routing, but only `acp usage` may remove it.
  assert.equal(storedUsage(dataDir, () => NOW).remainingCapacity('codex'), undefined);
  const db = new DatabaseSync(path.join(dataDir, 'acp.sqlite'));
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM agent_usage').get() as { n: number }).n, 1);
  db.close();

  const other = tempDir();
  const store = new DatabaseSync(path.join(other, 'acp.sqlite'));
  store.exec('CREATE TABLE tasks (id TEXT)');
  store.close();
  assert.equal(storedUsage(other, () => NOW).remainingCapacity('codex'), undefined);
  const check = new DatabaseSync(path.join(other, 'acp.sqlite'));
  assert.equal(check.prepare("SELECT name FROM sqlite_master WHERE name = 'agent_usage'").get(), undefined);
  check.close();
});

test('routing still reads a store that an interrupted write left with a journal to roll back', async () => {
  const { storedUsage } = await import('../src/usage/service.js');
  const { DatabaseSync } = await import('node:sqlite');
  const writing = tempDir();
  const ledger = new UsageLedger(writing, () => NOW);
  ledger.save([reading({ used: 40 })]);
  ledger.close();
  // A write that never finished: copy the files while it is still open, as a
  // crash would leave them. A tiny cache makes SQLite write the journal.
  const db = new DatabaseSync(path.join(writing, 'acp.sqlite'));
  db.exec('PRAGMA cache_size=1; BEGIN');
  for (let i = 0; i < 12; i++) db.exec('INSERT INTO agent_usage(agent_id,window_name,window_minutes,used,limit_value,unit,resets_at,source,origin,plan,checked_at) SELECT agent_id,window_name,window_minutes,99,limit_value,unit,resets_at,source,origin,plan,checked_at FROM agent_usage');
  const crashed = tempDir();
  for (const name of ['acp.sqlite', 'acp.sqlite-journal']) fs.copyFileSync(path.join(writing, name), path.join(crashed, name));
  db.exec('ROLLBACK');
  db.close();
  assert.equal(storedUsage(crashed, () => NOW).remainingCapacity('codex'), 0.6);
});

test('routing creates no store even if the file goes away while it is being opened', async () => {
  const { storedUsage } = await import('../src/usage/service.js');
  const dataDir = tempDir();
  // Stands in for a file removed between a check and the open: whatever is
  // checked first, the open itself must not create the file.
  const realExists = fs.existsSync;
  fs.existsSync = () => true;
  try {
    assert.equal(storedUsage(dataDir, () => NOW).remainingCapacity('codex'), undefined);
  } finally {
    fs.existsSync = realExists;
  }
  assert.deepEqual(fs.readdirSync(dataDir), []);
});

test('the store is opened by URL only on Node versions whose SQLite module takes one', () => {
  // node:sqlite accepts a URL path from Node 22.15.0 and 23.10.0.
  for (const version of ['22.5.0', '22.14.1', '23.9.0']) assert.equal(urlPathSupported(version), false, version);
  for (const version of ['22.15.0', '22.21.1', '23.10.0', '24.0.0', '26.1.0']) assert.equal(urlPathSupported(version), true, version);
});

test('unsupported SQLite versions refuse to open rather than risk creating a store', () => {
  const dataDir = tempDir();
  const ledger = new UsageLedger(dataDir, () => NOW);
  ledger.save([reading({ used: 40 })]);
  ledger.close();
  assert.throws(() => openExisting(path.join(dataDir, 'acp.sqlite'), false), /Node.*22\.15/);
  const empty = tempDir();
  const realExists = fs.existsSync;
  fs.existsSync = () => true;
  try {
    assert.throws(() => openExisting(path.join(empty, 'acp.sqlite'), false), /Node.*22\.15/);
  } finally {
    fs.existsSync = realExists;
  }
  assert.deepEqual(fs.readdirSync(empty), []);

});

test('the Codex usage probe does not hand ACP_API_TOKEN to Codex', async () => {
  const before = process.env.ACP_API_TOKEN;
  process.env.ACP_API_TOKEN = 'probe-token-0123456789';
  try {
    // Stands in for Codex: answers the first request with whether it sees the token.
    const script = "process.stdin.once('data',()=>console.log(JSON.stringify({sees:Object.keys(process.env).some(name=>name.toUpperCase()==='ACP_API_TOKEN')})))";
    const [answer] = await rpcSession(process.execPath, ['-e', script], [{ id: 1 }], () => true, 10_000);
    assert.deepEqual(answer, { sees: false });
  } finally {
    if (before === undefined) delete process.env.ACP_API_TOKEN; else process.env.ACP_API_TOKEN = before;
  }
});

test('the task store waits out a lock that clears within a moment', async () => {
  const { Store } = await import('../src/storage/db.js');
  const dataDir = tempDir();
  const store = new Store(dataDir);
  // The wait itself, checked directly: the brief contention below can pass
  // without it when this process is slow to reach its write.
  const timeout = (store as unknown as { db: { prepare(sql: string): { get(): unknown } } }).db.prepare('PRAGMA busy_timeout').get() as Record<string, number>;
  assert.equal(Object.values(timeout)[0], 100);
  // Another process holds the write lock for 10 ms, as a usage refresh's
  // brief write does. Short, so a busy test machine still fits in the 100 ms wait.
  const holder = spawn(process.execPath, ['--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(${JSON.stringify(path.join(dataDir, 'acp.sqlite'))});
    db.exec('BEGIN IMMEDIATE'); console.log('locked');
    const end = Date.now() + 10; while (Date.now() < end) {}
    db.exec('COMMIT');`], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise<void>(resolve => holder.stdout.once('data', () => resolve()));
  store.upsertTask({ id: 'T-brief-lock' } as never);
  assert.equal(store.getTask('T-brief-lock')?.task.id, 'T-brief-lock');
  await new Promise(resolve => holder.on('close', resolve));
  store.close();
});

test('POST /api/usage/refresh gives up on a held lock within the UI budget', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { startUi } = await import('../src/cli/ui.js');
  const dataDir = tempDir();
  new UsageLedger(dataDir, () => NOW).close();
  // No codex on PATH, so the refresh reads this log and then must write it.
  const codexHome = tempDir();
  const day = path.join(codexHome, 'sessions', '2026', '12', '02');
  fs.mkdirSync(day, { recursive: true });
  fs.writeFileSync(path.join(day, 'rollout-x.jsonl'), `${JSON.stringify({ ...JSON.parse(CODEX_LOG_LINE), timestamp: new Date().toISOString() })}\n`);
  const saved = { CODEX_HOME: process.env.CODEX_HOME, PATH: process.env.PATH };
  process.env.CODEX_HOME = codexHome;
  process.env.PATH = tempDir();
  const holder = new DatabaseSync(path.join(dataDir, 'acp.sqlite'));
  holder.exec('BEGIN EXCLUSIVE');
  const server = startUi({ config: { dataDir }, store: {} } as never, 0, '127.0.0.1', { ACP_API_TOKEN: 'usage-test-instance-token' });
  try {
    await listening(server);
    const { port } = server.address() as { port: number };
    const started = Date.now();
    const response = await fetch(`http://127.0.0.1:${port}/api/usage/refresh`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer usage-test-instance-token' }, body: '{}' });
    const waited = Date.now() - started;
    assert.notEqual(response.status, 200);
    assert.match(String((await response.json() as { error?: string }).error), /locked|busy/i);
    assert.ok(waited < 2000, `the route waited ${waited} ms; the writer's own wait is 5 s`);
  } finally {
    holder.exec('ROLLBACK');
    holder.close();
    process.env.PATH = saved.PATH;
    if (saved.CODEX_HOME === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = saved.CODEX_HOME;
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('a usage report still reads the last committed readings after a writer died mid-write', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { spawnSync } = await import('node:child_process');
  const dataDir = tempDir();
  const file = path.join(dataDir, 'acp.sqlite');
  const ledger = new UsageLedger(dataDir, () => NOW);
  ledger.save([reading({ used: 42 })]);
  ledger.close();
  // A writer that spills changed pages into the file and is then killed
  // leaves a hot rollback journal behind.
  const script = `const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(${JSON.stringify(file)});
    db.exec('PRAGMA cache_size = 1; BEGIN; CREATE TABLE filler (x BLOB)');
    const insert = db.prepare('INSERT INTO filler VALUES (randomblob(4000))'); for (let i = 0; i < 200; i++) insert.run();
    db.exec('UPDATE agent_usage SET used = 99');
    process.kill(process.pid, 'SIGKILL');`;
  spawnSync(process.execPath, ['-e', script]);
  assert.ok(fs.existsSync(`${file}-journal`), 'the killed writer left a journal');
  const report = usageReport({ dataDir, now: NOW });
  assert.deepEqual(report.agents.find(agent => agent.id === 'codex')?.readings.map(r => r.used), [42]);
  // Recovery restored the committed state; the reader added nothing.
  const check = new DatabaseSync(file);
  assert.equal(check.prepare("SELECT name FROM sqlite_master WHERE name='filler'").get(), undefined);
  check.close();
});

test('a reader that fails while setting up closes the connection it opened', { skip: !fs.existsSync('/dev/fd') && 'needs /dev/fd to count open files' }, async () => {
  // The same setup runs on the hot-journal recovery connection; a failure
  // there must not leave a handle on the shared database for the runtime.
  const { DatabaseSync } = await import('node:sqlite');
  const dataDir = tempDir();
  new UsageLedger(dataDir, () => NOW).close();
  const before = fs.readdirSync('/dev/fd').length;
  const holder = new DatabaseSync(path.join(dataDir, 'acp.sqlite'));
  holder.exec('BEGIN EXCLUSIVE');
  try {
    assert.throws(() => new UsageLedger(dataDir, () => NOW, { lookup: true }), /locked|busy/i);
  } finally {
    holder.exec('ROLLBACK');
    holder.close();
  }
  // Counted once the holder is gone: SQLite defers closing a file while
  // another connection in the process still holds locks on it.
  assert.equal(fs.readdirSync('/dev/fd').length, before, 'the failed reader left its connection open');
});
