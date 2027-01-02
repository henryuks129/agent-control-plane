import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { AGENTS, agentById } from '../src/providers/registry.js';
import { agentStatus, listAgents, type CommandResult, type CommandRunner, type InteractiveRunner } from '../src/providers/detect.js';
import { runAgent } from '../src/providers/run.js';
import { runAgentsCommand } from '../src/providers/cli.js';
import { resolveCommand } from '../src/cli/command.js';
import { OPENCODE_AUTH_LIST, OPENCODE_MODELS_NO_KEY, OPENCODE_MODELS_VERBOSE, OPENCODE_MODELS_VERBOSE_WINDOWS } from './fixtures/agent-output.js';

// Finding agents, telling whether each can work, and signing one in through
// its own tool. The tools are stood in for with their real output.
const ok = (stdout: string, stderr = ''): CommandResult => ({ code: 0, stdout, stderr, missing: false });
const failed = (stderr: string): CommandResult => ({ code: 1, stdout: '', stderr, missing: false });
const missing: CommandResult = { code: null, stdout: '', stderr: '', missing: true };
const NO_CREDENTIALS = '\u001b[0m\n┌  Credentials \u001b[90m~/.local/share/opencode/auth.json\n│\n└  0 credentials\n';

function fakeTools(table: Record<string, CommandResult>): CommandRunner {
  return async (binary, args) => table[`${binary} ${args.join(' ')}`] ?? missing;
}

const opencode = agentById('opencode')!;

// ---- OpenCode's models, free and paid ----

test('OpenCode models are read from its own price list: zero cost is free', () => {
  const models = opencode.parseModels!(OPENCODE_MODELS_VERBOSE);
  assert.deepEqual(models, [
    { id: 'opencode/beam-free', free: true },
    { id: 'opencode/big-pickle', free: true },
    { id: 'cloudflare-workers-ai/@cf/meta/llama-4-scout-17b-16e-instruct', free: false },
    { id: 'zai/glm-4.5-flash', free: true },
    { id: 'zai/glm-5.4', free: false },
    { id: 'zai-coding-plan/glm-5.4', free: true },
  ]);
  assert.deepEqual(opencode.parseModels!(''), []);
});

test('OpenCode models are read the same way on Windows, where its lines end in \\r\\n', () => {
  assert.deepEqual(opencode.parseModels!(OPENCODE_MODELS_VERBOSE_WINDOWS), [
    { id: 'opencode/big-pickle', free: true },
    { id: 'opencode/claude-fable-5', free: false },
  ]);
});

test('OpenCode with no provider key is ready, because its free models need none', async () => {
  const status = await agentStatus(opencode, fakeTools({
    'opencode --version': ok('1.19.6\n'),
    'opencode auth list': ok(NO_CREDENTIALS),
    'opencode models --verbose': ok(OPENCODE_MODELS_NO_KEY),
  }));
  assert.equal(status.signedIn, false);
  assert.equal(status.ready, true);
  assert.deepEqual(status.models, [{ id: 'opencode/beam-free', free: true }, { id: 'opencode/big-pickle', free: true }]);
  assert.equal(status.next, undefined, 'nothing has to be fixed');
});

test('OpenCode with keys saved lists its providers and every model it can use', async () => {
  const status = await agentStatus(opencode, fakeTools({
    'opencode --version': ok('1.19.6\n'),
    'opencode auth list': ok(OPENCODE_AUTH_LIST),
    'opencode models --verbose': ok(OPENCODE_MODELS_VERBOSE),
  }));
  assert.deepEqual({ signedIn: status.signedIn, ready: status.ready, detail: status.detail }, { signedIn: true, ready: true, detail: '2 providers: Cloudflare Workers AI, Z.AI' });
  assert.equal(status.models!.length, 6);
});

test('OpenCode with no key and no model list is not ready, and says how to fix it', async () => {
  const status = await agentStatus(opencode, fakeTools({
    'opencode --version': ok('1.19.6\n'),
    'opencode auth list': ok(NO_CREDENTIALS),
    'opencode models --verbose': failed('network error'),
  }));
  assert.equal(status.ready, false);
  assert.match(status.next!, /acp connect opencode/);
});

// ---- The agents ACP knows ----

test('the agents ACP knows, in the order they are shown', () => {
  assert.deepEqual(AGENTS.map(agent => agent.id), ['claude', 'codex', 'opencode', 'antigravity', 'gemini', 'qwen', 'amp', 'kiro', 'copilot', 'cline', 'goose', 'pi', 'aider', 'grok', 'kilo', 'kimi', 'vibe']);
});

test('every agent has an official install command and a way to sign in', () => {
  for (const agent of AGENTS) {
    assert.ok(agent.install.length > 0, agent.id);
    assert.match(agent.docs, /^https:\/\//, agent.id);
    assert.ok(Array.isArray(agent.signInArgs) || Boolean(agent.signInSteps), agent.id);
  }
  assert.equal(agentById('gemini')!.install, 'npm install -g @google/gemini-cli');
  assert.equal(agentById('antigravity')!.install, 'curl -fsSL https://antigravity.google/cli/install.sh | bash');
  assert.equal(agentById('qwen')!.install, 'npm install -g @qwen-code/qwen-code@latest');
  assert.equal(agentById('amp')!.install, 'curl -fsSL https://ampcode.com/install.sh | bash');
  assert.equal(agentById('grok')!.install, 'curl -fsSL https://x.ai/cli/unified/install.sh | bash');
  assert.equal(agentById('kilo')!.install, 'npm install -g @kilocode/cli');
  assert.equal(agentById('kimi')!.install, 'curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash');
  assert.equal(agentById('vibe')!.install, 'curl -LsSf https://mistral.ai/vibe/install.sh | bash');
});

test('each new agent starts in its documented non-interactive form', () => {
  // Gemini CLI and Qwen Code run headless when standard input is not a terminal.
  assert.deepEqual(agentById('gemini')!.runArgs('ask', '/w'), ['--approval-mode', 'plan']);
  assert.deepEqual(agentById('gemini')!.runArgs('edit', '/w', 'flash'), ['--approval-mode', 'auto_edit', '--model', 'flash']);
  assert.deepEqual(agentById('qwen')!.runArgs('ask', '/w'), ['--approval-mode', 'plan']);
  assert.deepEqual(agentById('qwen')!.runArgs('edit', '/w', 'qwen3-coder-plus'), ['--approval-mode', 'auto-edit', '--model', 'qwen3-coder-plus']);
  // Amp's execute mode reads the request piped to it.
  assert.deepEqual(agentById('amp')!.runArgs('edit', '/w'), ['-x']);
  assert.deepEqual(agentById('amp')!.runArgs('edit', '/w', 'openai/gpt-6'), ['-x', '--model', 'openai/gpt-6']);
  // Antigravity reads requests as JSON lines on standard input.
  assert.deepEqual(agentById('antigravity')!.runArgs('edit', '/w'), ['--input-format', 'stream-json', '--output-format', 'stream-json', '--mode', 'accept-edits']);
  assert.equal(agentById('antigravity')!.encodeInput!('Say "hi"'), '{"event":"user","message":{"content":"Say \\"hi\\""}}\n');
});

test('Kilo Code, Kimi Code and Mistral Vibe read a single request from standard input', () => {
  assert.deepEqual(agentById('kilo')!.runArgs('ask', '/w'), ['run', '--agent', 'ask']);
  assert.deepEqual(agentById('kilo')!.runArgs('edit', '/w', 'kilo/free'), ['run', '--agent', 'code', '--auto', '--model', 'kilo/free']);
  assert.deepEqual(agentById('kimi')!.runArgs('edit', '/w', 'k2'), ['--model', 'k2', '--output-format', 'text', '--prompt', '--stdin']);
  // Naming tools turns every other one off, so nothing is left that writes.
  assert.deepEqual(agentById('vibe')!.runArgs('ask', '/w'), ['--enabled-tools', 'read_file', '--enabled-tools', 'grep', '--prompt']);
  assert.deepEqual(agentById('vibe')!.runArgs('edit', '/w', 'devstral'), ['--approval-policy', 'accept-edits', '--model', 'devstral', '--prompt']);
});

test('agents with no read-only mode, and one ACP cannot start yet, say so', () => {
  assert.deepEqual(AGENTS.filter(agent => !agent.readOnly).map(agent => agent.id), ['antigravity', 'amp', 'cline', 'goose', 'grok', 'kimi']);
  assert.deepEqual(AGENTS.filter(agent => agent.cannotRun).map(agent => agent.id), ['grok']);
});

test('the version is asked for in each tool\'s own way', async () => {
  const asked: string[] = [];
  await listAgents(async (binary, args) => { asked.push(`${binary} ${args.join(' ')}`); return missing; });
  assert.ok(asked.includes('amp version'));
  assert.ok(asked.includes('grok version'));
  assert.ok(asked.includes('gemini --version'));
});

test('an installed agent with no sign-in check is ready, and its sign-in is shown as not checked', async () => {
  const status = await agentStatus(agentById('gemini')!, fakeTools({ 'gemini --version': ok('0.40.0\n') }));
  assert.deepEqual({ installed: status.installed, version: status.version, signedIn: status.signedIn, ready: status.ready }, { installed: true, version: '0.40.0', signedIn: null, ready: true });
});

test('an agent that is not installed shows its official install command', async () => {
  const status = await agentStatus(agentById('qwen')!, fakeTools({}));
  assert.equal(status.ready, false);
  assert.equal(status.next, 'install it: npm install -g @qwen-code/qwen-code@latest');
});

// ---- `acp agents` ----

const here = { root: '.', worktreeDir: './worktrees', dataDir: './.data' };
const CLAUDE_IN = JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: 'person@example.com', orgName: 'Private Org', subscriptionType: 'pro' });

test('acp agents says, for each agent, installed, signed in, models and what to do', async () => {
  const { output, exitCode } = await runAgentsCommand('agents:list', [], here, { run: fakeTools({
    'claude --version': ok('2.1.190 (Claude Code)\n'),
    'claude auth status': ok(CLAUDE_IN),
    'codex --version': ok('codex-cli 0.160.0\n'),
    'codex login status': failed('Not logged in\n'),
    'opencode --version': ok('1.19.6\n'),
    'opencode auth list': ok(NO_CREDENTIALS),
    'opencode models --verbose': ok(OPENCODE_MODELS_NO_KEY),
    'gemini --version': ok('0.40.0\n'),
  }) });
  assert.equal(exitCode, 0);
  assert.match(output, /Claude Code \(claude\) 2\.1\.190\n  Installed  yes\n  Signed in  yes, Claude Pro plan\n  Ready      yes/);
  assert.match(output, /Codex \(codex\) 0\.160\.0\n  Installed  yes\n  Signed in  no\n  Ready      no\n  To fix     run acp connect codex \(it opens codex login\)/);
  assert.match(output, /OpenCode \(opencode\) 1\.19\.6\n  Installed  yes\n  Signed in  no provider key saved\n  Ready      yes\n  Models     2 free, 0 paid\n  Free       opencode\/beam-free, opencode\/big-pickle/);
  assert.match(output, /Gemini CLI \(gemini\) 0\.40\.0\n  Installed  yes\n  Signed in  not checked: Gemini CLI has no command that reports it/);
  assert.match(output, /Qwen Code \(qwen\)\n  Installed  no\n  To fix     install it: npm install -g @qwen-code\/qwen-code@latest/);
  assert.match(output, /Amp \(amp\)[\s\S]*Grok Build, formerly Cursor CLI \(grok\)/);
  assert.doesNotMatch(output, /person@example\.com|Private Org/);
});

test('acp agents groups paid OpenCode models by provider instead of listing them all', async () => {
  const { output } = await runAgentsCommand('agents:list', [], here, { run: fakeTools({
    'opencode --version': ok('1.19.6\n'),
    'opencode auth list': ok(OPENCODE_AUTH_LIST),
    'opencode models --verbose': ok(OPENCODE_MODELS_VERBOSE),
  }) });
  assert.match(output, /Models     4 free, 2 paid\n  Free       opencode\/beam-free, opencode\/big-pickle, zai\/glm-4\.5-flash, zai-coding-plan\/glm-5\.4\n  Paid       cloudflare-workers-ai \(1\), zai \(1\)/);
});

test('acp agents says which agents run only with --edit, and which cannot run yet', async () => {
  const { output } = await runAgentsCommand('agents:list', [], here, { run: fakeTools({ 'amp version': ok('0.0.1700000000\n'), 'grok version': ok('grok 2.0.1\n') }) });
  assert.match(output, /Amp \(amp\)[^\n]*\n(  .*\n)*  Note       it has no read-only mode, so it runs only with --edit/);
  assert.match(output, /\(grok\)[^\n]*\n(  .*\n)*  Note       acp run cannot start it yet: /);
});

// ---- Runs ----

function tempRepo(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-onboard-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  fs.writeFileSync(path.join(root, 'README.md'), 'hello\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  return root;
}

test('OpenCode with no key still runs, on a free model', async () => {
  const root = tempRepo();
  const started: string[][] = [];
  const tools: CommandRunner = async (binary, args) => {
    if (binary !== 'opencode') return missing;
    if (args[0] === '--version') return ok('1.19.6\n');
    if (args[0] === 'auth') return ok(NO_CREDENTIALS);
    if (args[0] === 'models') return ok(OPENCODE_MODELS_NO_KEY);
    started.push(args);
    return ok('hi\n');
  };
  const result = await runAgent({ root, worktreeDir: path.join(root, 'w'), dataDir: root, agentId: 'opencode', request: 'Say hi', mode: 'ask', files: [], runId: 'r1', model: 'opencode/big-pickle' }, { run: tools });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(started, [['run', '--agent', 'plan', '--model', 'opencode/big-pickle']]);
});

test('an agent with no read-only mode is not started for a question, and the message says to add --edit', async () => {
  const root = tempRepo();
  let started = false;
  const tools: CommandRunner = async (binary, args) => {
    if (args[0] === 'version') return ok('0.0.1700000000\n');
    started = true;
    return ok('');
  };
  await assert.rejects(
    runAgent({ root, worktreeDir: path.join(root, 'w'), dataDir: root, agentId: 'amp', request: 'x', mode: 'ask', files: [], runId: 'r2' }, { run: tools }),
    /Amp has no read-only mode\. Add --edit/,
  );
  assert.equal(started, false);
});

test('Antigravity gets the request as a JSON line on standard input', async () => {
  const root = tempRepo();
  const inputs: string[] = [];
  const tools: CommandRunner = async (binary, args, options) => {
    if (args[0] === '--version') return ok('agy 1.5.14\n');
    inputs.push(options!.input!);
    return ok('');
  };
  await runAgent({ root, worktreeDir: path.join(root, 'w'), dataDir: root, agentId: 'antigravity', request: 'Say hi', mode: 'edit', files: [], runId: 'r3' }, { run: tools });
  assert.deepEqual(JSON.parse(inputs[0]), { event: 'user', message: { content: 'Say hi' } });
});

test('an agent ACP cannot start yet is refused with the reason', async () => {
  const tools: CommandRunner = async (binary, args) => (args[0] === 'version' ? ok('grok 2.0.1\n') : ok(''));
  await assert.rejects(
    runAgent({ root: '.', worktreeDir: '.', dataDir: '.', agentId: 'grok', request: 'x', mode: 'edit', files: [], runId: 'r4' }, { run: tools }),
    /Grok Build, formerly Cursor CLI: acp cannot start it yet, because .*standard input/,
  );
});

test('a run refused for an expired sign-in points to acp connect', async () => {
  const root = tempRepo();
  const tools: CommandRunner = async (binary, args) => {
    if (args[0] === '--version') return ok('0.40.0\n');
    return failed('Error: authentication required\n');
  };
  const { output } = await runAgentsCommand('agents:run', ['gemini', 'Say hi'], { root, worktreeDir: path.join(root, 'w'), dataDir: root }, { run: tools });
  assert.match(output, /Gemini CLI's sign-in was refused\. Sign in again with: acp connect gemini --again/);
});

// ---- `acp connect` ----

function connectDeps(run: CommandRunner, launched: string[]) {
  const said: string[] = [];
  const interactive: InteractiveRunner = async (binary, args) => { launched.push(`${binary} ${args.join(' ')}`.trim()); return { code: 0, missing: false }; };
  return { said, deps: { run, interactive, say: (line: string) => said.push(line) } };
}

test('acp connect is one word', () => {
  assert.deepEqual(resolveCommand(['connect', 'codex']), { command: 'agents:connect', args: ['codex'] });
});

test('acp connect leaves an agent that is already signed in alone', async () => {
  const launched: string[] = [];
  const { deps } = connectDeps(fakeTools({ 'claude --version': ok('2.1.190'), 'claude auth status': ok(CLAUDE_IN) }), launched);
  const result = await runAgentsCommand('agents:connect', ['claude'], here, deps);
  assert.equal(result.exitCode, 0);
  assert.match(result.output, /Claude Code is already signed in \(Claude Pro plan\)\. Nothing to do\./);
  assert.deepEqual(launched, []);
});

test('acp connect --again signs in again when the tool says signed in but its service refused the sign-in', async () => {
  const launched: string[] = [];
  const { deps } = connectDeps(fakeTools({ 'claude --version': ok('2.1.190'), 'claude auth status': ok(CLAUDE_IN) }), launched);
  const result = await runAgentsCommand('agents:connect', ['claude', '--again'], here, deps);
  assert.deepEqual(launched, ['claude auth login']);
  assert.equal(result.exitCode, 0);
});

test('acp connect opens the agent\'s own sign-in, then checks again', async () => {
  const launched: string[] = [];
  let signedIn = false;
  const run: CommandRunner = async (binary, args) => {
    if (args[0] === '--version') return ok('codex-cli 0.160.0');
    return signedIn ? ok('Logged in using ChatGPT\n') : failed('Not logged in\n');
  };
  const { deps, said } = connectDeps(run, launched);
  deps.interactive = async (binary, args) => { launched.push(`${binary} ${args.join(' ')}`); signedIn = true; return { code: 0, missing: false }; };
  const result = await runAgentsCommand('agents:connect', ['codex'], here, deps);
  assert.deepEqual(launched, ['codex login']);
  assert.match(said.join('\n'), /Opening Codex's own sign-in: codex login/);
  assert.equal(result.exitCode, 0);
  assert.match(result.output, /Codex is signed in \(with ChatGPT\)\. acp will use it\./);
});

test('acp connect says so when the sign-in did not finish', async () => {
  const launched: string[] = [];
  const { deps } = connectDeps(fakeTools({ 'codex --version': ok('codex-cli 0.160.0'), 'codex login status': failed('Not logged in\n') }), launched);
  const result = await runAgentsCommand('agents:connect', ['codex'], here, deps);
  assert.equal(result.exitCode, 1);
  assert.match(result.output, /Codex is still not signed in\./);
});

test('acp connect does not install anything: it shows the install command', async () => {
  const launched: string[] = [];
  const { deps } = connectDeps(fakeTools({}), launched);
  const result = await runAgentsCommand('agents:connect', ['amp'], here, deps);
  assert.equal(result.exitCode, 1);
  assert.match(result.output, /Amp is not installed\. To install it, run: curl -fsSL https:\/\/ampcode\.com\/install\.sh \| bash/);
  assert.deepEqual(launched, []);
});

test('acp connect for an agent with no sign-in check opens it and explains the steps', async () => {
  const launched: string[] = [];
  const { deps, said } = connectDeps(fakeTools({ 'qwen --version': ok('0.20.0') }), launched);
  const result = await runAgentsCommand('agents:connect', ['qwen'], here, deps);
  assert.deepEqual(launched, ['qwen']);
  assert.match(said.join('\n'), /type \/auth/i);
  assert.equal(result.exitCode, 0);
  assert.match(result.output, /Qwen Code cannot report whether it is signed in/);
});

test('acp connect with no agent, or an unknown one, lists the agents', async () => {
  const { deps } = connectDeps(fakeTools({}), []);
  for (const args of [[], ['gpt']]) {
    const result = await runAgentsCommand('agents:connect', args, here, deps);
    assert.equal(result.exitCode, 1);
    assert.match(result.output, /acp connect <agent>[\s\S]*claude, codex, opencode, antigravity, gemini, qwen, amp, kiro, copilot, cline, goose, pi, aider, grok/);
  }
});

// ---- Kiro CLI, GitHub Copilot CLI, Cline, Goose, Pi and Aider ----

test('the second group of agents has official install commands', () => {
  assert.equal(agentById('kiro')!.install, 'curl -fsSL https://cli.kiro.dev/install | bash');
  assert.equal(agentById('copilot')!.install, 'npm install -g @github/copilot');
  assert.equal(agentById('cline')!.install, 'npm install -g cline');
  assert.equal(agentById('goose')!.install, 'curl -fsSL https://github.com/aaif-goose/goose/releases/download/stable/download_cli.sh | bash');
  assert.equal(agentById('pi')!.install, 'curl -fsSL https://pi.dev/install.sh | sh');
  assert.equal(agentById('aider')!.install, 'curl -LsSf https://aider.chat/install.sh | sh');
  assert.deepEqual(agentById('copilot')!.versionArgs, ['version']);
});

test('Kiro CLI reports its sign-in through kiro-cli whoami, without the profile name', () => {
  const kiro = agentById('kiro')!;
  assert.deepEqual(kiro.statusArgs, ['whoami']);
  // The documented signed-in output; the profile line names the person.
  assert.deepEqual(kiro.parseStatus!('Logged in with Builder ID\nProfile: builder-id-username\n'), { signedIn: true, detail: 'with Builder ID' });
  assert.deepEqual(kiro.parseStatus!('Logged in with IAM Identity Center (https://my-org.awsapps.com/start)\nProfile: someone\n'), { signedIn: true, detail: 'with IAM Identity Center' });
  assert.equal(kiro.parseStatus!('error: Not logged in\n').signedIn, false);
  assert.equal(kiro.parseStatus!('').signedIn, false);
});

test('the second group starts in each tool\'s documented non-interactive form', () => {
  assert.deepEqual(agentById('kiro')!.runArgs('ask', '/w'), ['chat', '--no-interactive', '--v3', '--trust-tools=read_file,grep_search']);
  assert.deepEqual(agentById('kiro')!.runArgs('edit', '/w', 'm'), ['chat', '--no-interactive', '--v3', '--trust-all-tools', '--model', 'm']);
  assert.deepEqual(agentById('copilot')!.runArgs('ask', '/w'), ['--no-ask-user', '--deny-tool=write']);
  assert.deepEqual(agentById('copilot')!.runArgs('edit', '/w', 'm'), ['--no-ask-user', '--allow-tool=write', '--model', 'm']);
  assert.deepEqual(agentById('cline')!.runArgs('edit', '/w', 'm'), ['--auto-approve', 'true', '--model', 'm']);
  assert.deepEqual(agentById('goose')!.runArgs('edit', '/w', 'm'), ['run', '-i', '-', '--quiet', '--model', 'm']);
  // Pi puts piped input before its first prompt, so the prompt argument is a
  // fixed sentence and the request itself stays on standard input.
  const pi = agentById('pi')!;
  assert.deepEqual(pi.runArgs('ask', '/w'), ['--print', '--tools', 'read,grep,find,ls', 'Do what the text above asks.']);
  assert.deepEqual(pi.runArgs('edit', '/w', 'm'), ['--print', '--model', 'm', 'Do what the text above asks.']);
  // Aider reads its request from a file; acp never passes it with --message.
  const aider = agentById('aider')!;
  assert.equal(aider.requestFile, true);
  assert.deepEqual(aider.runArgs('ask', '/w', undefined, '/tmp/r.md'), ['--message-file', '/tmp/r.md', '--yes-always', '--no-auto-commits', '--chat-mode', 'ask']);
  assert.deepEqual(aider.runArgs('edit', '/w', 'm', '/tmp/r.md'), ['--message-file', '/tmp/r.md', '--yes-always', '--no-auto-commits', '--model', 'm']);
});

test('Aider gets the request in a private file that is removed after the run, never as an argument', async () => {
  const root = tempRepo();
  const seen: Array<{ args: string[]; input?: string; content: string; mode: number }> = [];
  const tools: CommandRunner = async (binary, args, options) => {
    if (args[0] === '--version') return ok('aider 0.90.0\n');
    const file = args[args.indexOf('--message-file') + 1];
    seen.push({ args, input: options?.input, content: fs.readFileSync(file, 'utf8'), mode: fs.statSync(file).mode & 0o777 });
    return ok('done\n');
  };
  await runAgent({ root, worktreeDir: path.join(root, 'w'), dataDir: root, agentId: 'aider', request: 'Rotate the billing token', mode: 'ask', files: [], runId: 'r5' }, { run: tools });
  assert.equal(seen.length, 1);
  assert.match(seen[0].content, /Rotate the billing token$/);
  assert.equal(seen[0].args.some(arg => arg.includes('billing token')), false);
  assert.equal(seen[0].input, undefined, 'nothing is sent on standard input');
  if (process.platform !== 'win32') assert.equal(seen[0].mode, 0o600);
  const file = seen[0].args[seen[0].args.indexOf('--message-file') + 1];
  assert.equal(fs.existsSync(file), false, 'the request file is removed');
  assert.equal(file.startsWith(root), false, 'the request file is not in the project or the worktree');
});

test('acp connect for an agent with no sign-in command says what to set and opens nothing', async () => {
  const launched: string[] = [];
  const { deps } = connectDeps(fakeTools({ 'aider --version': ok('aider 0.90.0') }), launched);
  const result = await runAgentsCommand('agents:connect', ['aider'], here, deps);
  assert.deepEqual(launched, []);
  assert.equal(result.exitCode, 0);
  assert.match(result.output, /Aider has no sign-in command\. .*API key/);
});

test('acp connect opens the sign-in of the second group\'s tools', async () => {
  for (const [id, opened] of [['kiro', 'kiro-cli login'], ['copilot', 'copilot login'], ['cline', 'cline auth'], ['goose', 'goose configure'], ['pi', 'pi']] as const) {
    const launched: string[] = [];
    const binary = agentById(id)!.binary;
    const { deps } = connectDeps(fakeTools({ [`${binary} ${agentById(id)!.versionArgs.join(' ')}`]: ok('1.0.0') }), launched);
    await runAgentsCommand('agents:connect', [id], here, deps);
    assert.deepEqual(launched, [opened], id);
  }
});
