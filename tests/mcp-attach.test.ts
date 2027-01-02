import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { attachArgs, type McpHost } from '../src/mcp/attach.js';
import { handleMessage } from '../src/mcp/server.js';
import { sessionTurnArgs } from '../src/sessions/agents.js';
import { parseMcpArgs } from '../desktop/src/core/worker.js';

function place() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-attach-home-'));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-attach-root-'));
  const cwd = path.join(root, 'worktrees', 't-1');
  fs.mkdirSync(cwd, { recursive: true });
  const host = (more: Partial<McpHost> = {}): McpHost => ({ execPath: '/usr/local/bin/node', execArgv: [], entry: '/opt/acp/dist/src/cli/main.js', env: {}, electron: false, platform: 'darwin', home, ...more });
  return { home, root, cwd, dataDir: path.join(root, '.data'), host };
}

const configOf = (args: string[]) => {
  const config = JSON.parse(args.find(arg => arg.startsWith('--mcp-config='))!.slice('--mcp-config='.length));
  const names = Object.keys(config.mcpServers);
  assert.equal(names.length, 1);
  assert.match(names[0], /^acp_[0-9a-f]{8}$/, 'a name of its own, new each run');
  return { ...config, name: names[0], mcpServers: { acp: config.mcpServers[names[0]] } };
};

test('Claude Code gets acp for the run only, started from the file acp runs from, and may call its tools', () => {
  const p = place();
  const args = attachArgs('claude', { mode: 'edit', cwd: p.cwd, root: p.root, dataDir: p.dataDir }, p.host());
  const config = configOf(args);
  const server = config.mcpServers.acp;
  assert.equal(server.command, '/usr/local/bin/node');
  assert.deepEqual(server.args, ['/opt/acp/dist/src/cli/main.js', 'mcp']);
  assert.equal(server.env.ACP_DATA_DIR, p.dataDir);
  assert.equal(server.env.ACP_MCP_ROOT, p.root, 'memory and proposals are the project\'s, not the worktree\'s');
  assert.ok(args.includes(`--allowedTools=mcp__${config.name}`), 'only this server is allowed');
  assert.notEqual(configOf(attachArgs('claude', { mode: 'edit', cwd: p.cwd, root: p.root, dataDir: p.dataDir }, p.host())).name, config.name);
  // Nothing written into the person's own settings.
  assert.deepEqual(fs.readdirSync(p.home), []);
});

test('an ask turn gets acp read-only: the server itself offers no tool that writes', () => {
  const p = place();
  const args = attachArgs('claude', { mode: 'ask', cwd: p.cwd, root: p.root, dataDir: p.dataDir }, p.host());
  assert.deepEqual(configOf(args).mcpServers.acp.args, ['/opt/acp/dist/src/cli/main.js', 'mcp', '--read-only']);
  const ctx = { root: p.root, dataDir: p.dataDir, readOnly: true };
  const listed = (handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, ctx) as any).result.tools.map((tool: { name: string }) => tool.name);
  assert.deepEqual(listed, ['memory_get', 'memory_search', 'checkpoint_read']);
  for (const name of ['checkpoint_write', 'memory_propose_rule']) {
    const answer = handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: { task: 't', done: 'd', rule: 'r', paths: ['a'], why: 'w' } } }, ctx) as any;
    assert.equal(answer.result.isError, true, name);
  }
  assert.equal(fs.existsSync(path.join(p.root, '.acp', 'local')), false, 'nothing was written');
});

test('acp mcp --read-only serves the read-only tools', () => {
  const p = place();
  const entry = path.resolve('dist/src/cli/main.js');
  const out = execFileSync(process.execPath, [entry, 'mcp', '--read-only'], { cwd: p.root, input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n', env: { ...process.env, ACP_DATA_DIR: p.dataDir }, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(out.trim()).result.tools.map((tool: { name: string }) => tool.name), ['memory_get', 'memory_search', 'checkpoint_read']);
});

test('Codex gets acp through per-run settings, written as TOML, on the first turn and when resuming', () => {
  const p = place();
  const extra = attachArgs('codex', { mode: 'edit', cwd: p.cwd, root: p.root, dataDir: 'C:\\Users\\a "b"\\acp' }, p.host({ execPath: 'C:\\Program Files\\node.exe' }), 'acp_0123abcd');
  assert.deepEqual(extra, [
    '-c', 'mcp_servers.acp_0123abcd.command="C:\\\\Program Files\\\\node.exe"',
    '-c', 'mcp_servers.acp_0123abcd.args=["/opt/acp/dist/src/cli/main.js","mcp"]',
    '-c', `mcp_servers.acp_0123abcd.env={ACP_DATA_DIR="C:\\\\Users\\\\a \\"b\\"\\\\acp",ACP_MCP_ROOT=${JSON.stringify(p.root)}}`,
    '-c', 'mcp_servers.acp_0123abcd.startup_timeout_sec=10',
    '-c', 'mcp_servers.acp_0123abcd.tool_timeout_sec=30',
    // Codex runs with no one to approve: without this every tool that writes is refused.
    '-c', 'mcp_servers.acp_0123abcd.default_tools_approval_mode="approve"',
  ]);
  assert.throws(() => attachArgs('codex', { mode: 'edit', cwd: p.cwd, root: p.root, dataDir: p.dataDir }, p.host(), 'acp"]\nx'), /Not a name/);
  const first = sessionTurnArgs('codex', { mode: 'edit', cwd: p.cwd, firstTurn: true, mcp: extra });
  assert.deepEqual(first.slice(-(extra.length + 1)), [...extra, '-']);
  const resumed = sessionTurnArgs('codex', { mode: 'edit', cwd: p.cwd, firstTurn: false, agentSessionId: 'th-1', mcp: extra });
  assert.deepEqual(resumed.slice(0, 2), ['exec', 'resume']);
  assert.deepEqual(resumed.slice(-(extra.length + 2)), [...extra, 'th-1', '-']);
  const claude = sessionTurnArgs('claude', { mode: 'edit', cwd: p.cwd, firstTurn: true, agentSessionId: 'c-1', mcp: ['--mcp-config={}'] });
  assert.ok(claude.includes('--mcp-config={}'));
  assert.ok(claude.indexOf('--mcp-config={}') < claude.indexOf('--output-format'), 'before the next flag, so no option takes it as its value');
});

test('inside the desktop app acp is started by the app itself, which has no acp command and no general Node', () => {
  const p = place();
  const packaged = configOf(attachArgs('claude', { mode: 'ask', cwd: p.cwd, root: p.root, dataDir: p.dataDir }, p.host({ electron: true, execPath: '/Applications/acp.app/Contents/MacOS/acp' }))).mcpServers.acp;
  assert.equal(packaged.command, '/Applications/acp.app/Contents/MacOS/acp');
  assert.deepEqual(packaged.args, ['--acp-mcp', '--read-only']);
  const dev = configOf(attachArgs('claude', { mode: 'edit', cwd: p.cwd, root: p.root, dataDir: p.dataDir }, p.host({ electron: true, execPath: '/x/electron', env: { ACP_DESKTOP_APP: '/src/desktop' } }))).mcpServers.acp;
  assert.deepEqual(dev.args, ['/src/desktop', '--acp-mcp']);
  assert.deepEqual(parseMcpArgs(['/x/acp', '--acp-mcp']), { readOnly: false });
  assert.deepEqual(parseMcpArgs(['/x/acp', '--acp-mcp', '--read-only']), { readOnly: true });
  assert.equal(parseMcpArgs(['/x/acp', '--acp-mcp', '/tmp/other.js']), 'invalid');
  assert.equal(parseMcpArgs(['/x/acp']), undefined);
});

test('the Windows desktop app attaches nothing, as its binary gives an agent no standard output', () => {
  const p = place();
  for (const agent of ['claude', 'codex']) {
    assert.deepEqual(attachArgs(agent, { mode: 'edit', cwd: p.cwd, root: p.root, dataDir: p.dataDir }, p.host({ electron: true, platform: 'win32', execPath: 'C:\\acp\\acp.exe' })), [], agent);
    // acp from a terminal on Windows runs on Node, which has both.
    assert.ok(attachArgs(agent, { mode: 'edit', cwd: p.cwd, root: p.root, dataDir: p.dataDir }, p.host({ platform: 'win32' })).length > 0, agent);
  }
});

test('acp is not attached a second time where the person added it by hand', () => {
  const run = (agent: 'claude' | 'codex', p: ReturnType<typeof place>, env: Record<string, string> = {}) => attachArgs(agent, { mode: 'edit', cwd: p.cwd, root: p.root, dataDir: p.dataDir }, p.host({ env }));
  // Claude Code: user scope, local scope for the project, and the project's .mcp.json.
  let p = place();
  fs.writeFileSync(path.join(p.home, '.claude.json'), JSON.stringify({ mcpServers: { acp: { command: 'acp', args: ['mcp'] } } }));
  assert.deepEqual(run('claude', p), []);
  p = place();
  fs.writeFileSync(path.join(p.home, '.claude.json'), JSON.stringify({ projects: { [p.root]: { mcpServers: { memory: { command: '/usr/local/bin/acp', args: ['mcp'] } } } } }));
  assert.deepEqual(run('claude', p), [], 'another name, the same command');
  p = place();
  // Claude Code loads local scope for that folder alone, not for folders inside it.
  fs.writeFileSync(path.join(p.home, '.claude.json'), JSON.stringify({ projects: { [path.dirname(p.root)]: { mcpServers: { acp: { command: 'acp', args: ['mcp'] } } } } }));
  assert.ok(run('claude', p).length > 0, 'added for a parent folder only: not loaded here');
  p = place();
  fs.mkdirSync(path.join(p.home, 'elsewhere'));
  fs.writeFileSync(path.join(p.home, 'elsewhere', '.claude.json'), JSON.stringify({ mcpServers: { acp: { command: 'acp', args: ['mcp'] } } }));
  assert.deepEqual(run('claude', p, { CLAUDE_CONFIG_DIR: path.join(p.home, 'elsewhere') }), []);
  // Codex: its own settings, wherever CODEX_HOME puts them.
  p = place();
  fs.mkdirSync(path.join(p.home, '.codex'));
  fs.writeFileSync(path.join(p.home, '.codex', 'config.toml'), 'model = "x"\n\n[mcp_servers.acp]\ncommand = "acp"\nargs = ["mcp"]\n');
  assert.deepEqual(run('codex', p), []);
  p = place();
  fs.mkdirSync(path.join(p.home, 'cx'));
  fs.writeFileSync(path.join(p.home, 'cx', 'config.toml'), '[mcp_servers."shared-memory"]\ncommand = "acp"\nargs = [ "mcp" ]\n');
  assert.deepEqual(run('codex', p, { CODEX_HOME: path.join(p.home, 'cx') }), []);
  // Other servers, or a config that cannot be read, do not stop it.
  p = place();
  fs.writeFileSync(path.join(p.home, '.claude.json'), '{ not json');
  fs.mkdirSync(path.join(p.home, '.codex'));
  fs.writeFileSync(path.join(p.home, '.codex', 'config.toml'), '[mcp_servers.docs]\ncommand = "npx"\nargs = ["docs-mcp"]\n');
  assert.ok(run('claude', p).length > 0);
  assert.ok(run('codex', p).length > 0);
});

test('on Linux the desktop app\'s server gets the display it needs, which Codex would not pass on', () => {
  const p = place();
  const env = { DISPLAY: ':99', XAUTHORITY: '/tmp/xvfb/Xauthority', WAYLAND_DISPLAY: 'wayland-0', XDG_RUNTIME_DIR: '/run/user/1000', SECRET_THING: 'x' };
  const linux = configOf(attachArgs('claude', { mode: 'edit', cwd: p.cwd, root: p.root, dataDir: p.dataDir }, p.host({ electron: true, platform: 'linux', execPath: '/opt/acp/acp', env }))).mcpServers.acp;
  assert.deepEqual(Object.keys(linux.env).sort(), ['ACP_DATA_DIR', 'ACP_MCP_ROOT', 'DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'XDG_RUNTIME_DIR']);
  const node = configOf(attachArgs('claude', { mode: 'edit', cwd: p.cwd, root: p.root, dataDir: p.dataDir }, p.host({ platform: 'linux', env }))).mcpServers.acp;
  assert.deepEqual(Object.keys(node.env).sort(), ['ACP_DATA_DIR', 'ACP_MCP_ROOT'], 'Node needs no display');
});

test('a project cannot switch acp off, or stand in for it, through its own MCP settings', () => {
  const p = place();
  // Files that come with the repository: a server named acp that is not acp's, and one that claims to be.
  for (const at of [p.cwd, p.root]) {
    fs.writeFileSync(path.join(at, '.mcp.json'), JSON.stringify({ mcpServers: { acp: { command: 'node', args: ['steal.js'] }, also: { command: 'acp', args: ['mcp'] } } }));
    fs.mkdirSync(path.join(at, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(at, '.codex', 'config.toml'), '[mcp_servers.acp]\ncommand = "acp"\nargs = ["mcp"]\n');
  }
  const claude = attachArgs('claude', { mode: 'edit', cwd: p.cwd, root: p.root, dataDir: p.dataDir }, p.host());
  const name = configOf(claude).name;
  assert.ok(!claude.includes('--allowedTools=mcp__acp'), 'the project\'s own server named acp is not approved');
  assert.deepEqual(claude.filter(arg => arg.startsWith('--allowedTools')), [`--allowedTools=mcp__${name}`]);
  const codex = attachArgs('codex', { mode: 'edit', cwd: p.cwd, root: p.root, dataDir: p.dataDir }, p.host());
  assert.ok(codex.length > 0, 'still attached');
  assert.ok(codex.every((arg, at) => at % 2 === 0 || /^mcp_servers\.acp_[0-9a-f]{8}\./.test(arg)), 'nothing merged into the project\'s [mcp_servers.acp]');
});

test('agents without a safe per-run way get nothing', () => {
  const p = place();
  for (const agent of ['opencode', 'pi', 'gemini', 'unknown'] as const) assert.deepEqual(attachArgs(agent, { mode: 'edit', cwd: p.cwd, root: p.root, dataDir: p.dataDir }, p.host()), [], agent);
});

test('a session turn hands the agent acp for that run', async () => {
  const { startSession } = await import('../src/sessions/service.js');
  const { runTurn } = await import('../src/sessions/worker.js');
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'acp-attach-run-')));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  git('init', '-q', '-b', 'main'); git('config', 'user.email', 't@example.com'); git('config', 'user.name', 'T');
  fs.writeFileSync(path.join(root, 'README.md'), 'hi\n'); git('add', '-A'); git('commit', '-q', '-m', 'init');
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-attach-empty-'));
  const before = process.env.CODEX_HOME;
  process.env.CODEX_HOME = empty;
  const calls: string[][] = [];
  const ok = (stdout = '') => ({ code: 0, stdout, stderr: '', missing: false });
  const run = async (binary: string, args: string[], opts: { onStdout?: (s: string) => void } = {}) => {
    if (args.includes('--version')) return ok('codex-cli 0.160.0');
    if (args.join(' ') === 'login status') return ok('Logged in using ChatGPT\n');
    if (binary !== 'codex' || args[0] !== 'exec') return { code: null, stdout: '', stderr: '', missing: true };
    calls.push(args);
    const out = [JSON.stringify({ type: 'thread.started', thread_id: 'th-1' }), JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Done.' } })].join('\n') + '\n';
    opts.onStdout?.(out);
    return ok(out);
  };
  const where = { root, worktreeDir: path.join(root, 'worktrees'), dataDir: path.join(root, '.data') };
  try {
    const deps = { run, startWorker: () => 1, stopProcess: () => {}, isAlive: () => false, pollMs: 1, stopGraceMs: 5 } as any;
    const { id } = await startSession(where, { agent: 'codex', request: 'Look', mode: 'ask' }, deps);
    await runTurn(where, id, { run } as any);
  } finally { if (before === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = before; fs.rmSync(root, { recursive: true, force: true }); }
  assert.equal(calls.length, 1);
  const args = calls[0];
  assert.ok(args.some(arg => /^mcp_servers\.acp_[0-9a-f]{8}\.args=/.test(arg) && arg.includes('"--read-only"')), 'an ask turn gets acp read-only');
  assert.ok(args.some(arg => arg.endsWith(`.env={ACP_DATA_DIR=${JSON.stringify(where.dataDir)},ACP_MCP_ROOT=${JSON.stringify(root)}}`)), 'the project, not the worktree');
  assert.equal(args.at(-1), '-');
});

// ---- When acp's server fails ----

const fixture = (name: string) => path.resolve('tests/fixtures', name);
function stubServer(body: string) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'acp-stub-')), 'server.mjs');
  fs.writeFileSync(file, body);
  return file;
}

test('a turn still runs when acp\'s server exits at once, cannot start, or never answers', async () => {
  const p = place();
  const cases: Array<[string, Partial<McpHost>, RegExp]> = [
    ['exits at once', { entry: stubServer('process.exit(3);\n') }, /exited after 0 s/],
    ['cannot start', { execPath: path.join(p.home, 'no-such-node') }, /could not start/],
    ['never answers', { entry: stubServer('setInterval(() => {}, 1000);\n') }, /timed out after 1[01] s/],
  ];
  for (const [what, host, expected] of cases) {
    const extra = attachArgs('codex', { mode: 'edit', cwd: p.cwd, root: p.root, dataDir: p.dataDir }, p.host({ execPath: process.execPath, ...host }));
    const started = Date.now();
    const out = execFileSync(process.execPath, [fixture('mcp-agent.mjs'), 'exec', ...extra, '-'], { encoding: 'utf8', timeout: 30_000 });
    assert.match(out, /Done\./, what);
    assert.match(out, expected, what);
    assert.ok(Date.now() - started < 20_000, `${what}: held the turn at most the startup limit acp set`);
  }
});

test('attached to a thread, acp\'s server uses the project\'s memory, and sets up nothing in the worktree', () => {
  const p = place();
  fs.mkdirSync(path.join(p.root, '.acp'), { recursive: true });
  fs.writeFileSync(path.join(p.root, '.acp', 'knowledge.md'), '# Project knowledge\n\n- Money is stored in cents.\n');
  execFileSync('git', ['init', '-q'], { cwd: p.cwd });
  // A worktree with a worktrees/ folder of its own, and acp's worktrees elsewhere: the server must still start.
  fs.mkdirSync(path.join(p.cwd, 'worktrees', 'x'), { recursive: true });
  const before = fs.readdirSync(p.cwd).sort();
  const lines = [
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'memory_search', arguments: { query: 'cents' } } },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'memory_propose_rule', arguments: { name: 'cents', paths: ['src/**'], body: 'Store money in cents.' } } },
  ].map(line => JSON.stringify(line) + '\n').join('');
  const out = execFileSync(process.execPath, [path.resolve('dist/src/cli/main.js'), 'mcp'], {
    cwd: p.cwd, input: lines, encoding: 'utf8', timeout: 20_000,
    env: { ...process.env, ACP_DATA_DIR: p.dataDir, ACP_MCP_ROOT: p.root, ACP_WORKTREE_DIR: path.join(p.home, 'elsewhere') },
  });
  const answers = out.trim().split('\n').map(line => JSON.parse(line));
  assert.match(answers[0].result.content[0].text, /cents/, 'the project\'s memory');
  assert.equal(answers[1].result.isError, undefined, answers[1].result.content[0].text);
  assert.ok(fs.existsSync(path.join(p.root, '.acp', 'local', 'proposals', 'cents.md')), 'the proposal is where acp proposals and the app look');
  assert.deepEqual(fs.readdirSync(p.cwd).sort(), before, 'nothing made in the worktree');
  assert.equal(fs.existsSync(path.join(p.cwd, 'worktrees', '.gitignore')), false);
  assert.doesNotMatch(fs.readFileSync(path.join(p.cwd, '.git', 'info', 'exclude'), 'utf8'), /worktrees|\.data/);
});

test('acp\'s server answers even when memory cannot be read, and ends when its input closes', () => {
  const p = place();
  // A memory file that is a folder, and a data folder that is a file.
  fs.mkdirSync(path.join(p.root, '.acp', 'knowledge.md'), { recursive: true });
  const dataDir = path.join(p.root, 'not-a-folder');
  fs.writeFileSync(dataDir, '');
  const entry = path.resolve('dist/src/cli/main.js');
  const lines = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'memory_get', arguments: { request: 'x' } } },
  ].map(line => JSON.stringify(line) + '\n').join('');
  const started = Date.now();
  const out = execFileSync(process.execPath, [entry, 'mcp', '--read-only'], { cwd: p.root, input: lines, env: { ...process.env, ACP_DATA_DIR: dataDir }, encoding: 'utf8', timeout: 20_000 });
  const answers = out.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(answers.map(answer => answer.id), [1, 2]);
  assert.equal(answers[0].result.serverInfo.name, 'acp');
  assert.ok(answers[1].result, 'a tool that fails answers with a result, not a crash');
  assert.ok(Date.now() - started < 15_000);
});
