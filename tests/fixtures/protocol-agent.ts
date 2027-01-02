// An agent that speaks the Agent Client Protocol, for tests. It is started as
// a real program: `node protocol-agent.js <scenario> <state file> [<modes>]`.
// Its conversations live in the state file, so a second process can return to
// one. Modes are separated by commas; the conversation starts in the first.

import fs from 'node:fs';
import readline from 'node:readline';

const [scenario, stateFile, modeList = 'build,plan'] = process.argv.slice(2);
type State = { conversations: Record<string, string[]>; log: unknown[] };
const load = (): State => { try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')) as State; } catch { return { conversations: {}, log: [] }; } };
const save = (change: (state: State) => void) => { const state = load(); change(state); fs.writeFileSync(stateFile, JSON.stringify(state)); };

const send = (message: object) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
const update = (sessionId: string, body: object) => send({ method: 'session/update', params: { sessionId, update: body } });
const say = (sessionId: string, text: string, messageId?: string) => update(sessionId, { sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text } });

const modes = modeList.split(',').filter(value => scenario !== 'no-ask-mode' || value !== 'plan');
let mode = modes[0];
let model = 'free/one';
let cwd = '';
let nextId = 100;
let cancelled = () => {};
const waiting = new Map<number, (message: any) => void>();
const ask = (method: string, params: object) => new Promise<any>(resolve => { const id = nextId++; waiting.set(id, resolve); send({ id, method, params }); });

const options = () => [
  { id: 'model', category: 'model', type: 'select', currentValue: model, options: [{ group: 'g', name: 'Group', options: [{ value: 'free/one', name: 'One' }, { value: 'free/two', name: 'Two' }] }] },
  { id: 'mode', category: 'mode', type: 'select', currentValue: mode, options: modes.map(value => ({ value, name: value })) },
];

const choices = [
  { optionId: 'always', name: 'Always', kind: 'allow_always' },
  { optionId: 'yes', name: 'Once', kind: 'allow_once' },
  { optionId: 'no', name: 'No', kind: 'reject_once' },
];

async function prompt(id: number, sessionId: string, text: string) {
  save(state => { state.conversations[sessionId].push(text); state.log.push({ mode, model, prompt: text }); });
  const finish = (stopReason = 'end_turn') => send({ id, result: { stopReason } });
  const permission = async (toolCall: object, offered = choices) => {
    const answer = await ask('session/request_permission', { sessionId, toolCall, options: offered });
    save(state => state.log.push({ permission: answer.result.outcome }));
  };
  switch (scenario) {
    case 'permissions':
      update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'a', kind: 'edit', title: 'Write', locations: [{ path: `${cwd}/a.txt` }] });
      await permission({ toolCallId: 'a' }); // the kind and path were given earlier
      await permission({ toolCallId: 'b', kind: 'edit', locations: [{ path: `${cwd}/../outside.txt` }] });
      await permission({ toolCallId: 'c', kind: 'execute', title: 'curl -H "token: SECRET"', rawInput: { command: 'curl -H "token: SECRET"' } });
      await permission({ toolCallId: 'd', kind: 'read', locations: [{ path: `${cwd}/README.md` }] });
      await permission({ toolCallId: 'e', kind: 'edit', title: 'no path given' });
      await permission({ toolCallId: 'f', kind: 'edit', locations: [{ path: `${cwd}/a.txt` }] }, [choices[0]]);
      await permission({ toolCallId: 'g', kind: 'edit', locations: [{ path: `${cwd}/.git/hooks/x` }] });
      await permission({ toolCallId: 'h', kind: 'edit', locations: [{ path: `${cwd}/link/x` }] });
      say(sessionId, 'ok');
      return finish();
    case 'by-request':
      // Each message says what happens to it. The first one also carries acp's memory, so they are looked for inside it.
      if (text.includes('WAIT')) { const timer = setInterval(() => { if (fs.existsSync(`${stateFile}.go`)) { clearInterval(timer); say(sessionId, 'waited'); finish(); } }, 20); return; }
      if (text.includes('HANG')) { save(state => state.log.push({ pid: process.pid })); say(sessionId, 'thinking'); return; }
      // As OpenCode and Kilo Code do: a refusal ends their turn, reported as a normal end.
      if (text.includes('TESTS')) { say(sessionId, 'I will run the tests.'); await permission({ toolCallId: 'x', kind: 'execute', rawInput: { command: 'npm test' } }); return finish(); }
      if (text.includes('CARRY ON')) { await permission({ toolCallId: 'x', kind: 'execute', rawInput: { command: 'npm test' } }); say(sessionId, 'The tests were not run.'); return finish(); }
      if (text.includes('LATE')) {
        update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'early', kind: 'execute', status: 'pending', rawInput: {} });
        await permission({ toolCallId: 'x', kind: 'execute', rawInput: { command: 'npm test' } });
        update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'early', status: 'failed' });
        return finish();
      }
      say(sessionId, 'ok'); return finish();
    case 'asks-vaguely':
      update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'n', kind: 'execute', status: 'pending', rawInput: {} });
      update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'n', kind: 'execute', status: 'in_progress' });
      update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'n', kind: 'execute', status: 'in_progress', rawInput: { command: 'npm test' } });
      update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'r', kind: 'read', status: 'pending', locations: [{ path: `${cwd}/.env` }] });
      await permission({ toolCallId: 'r', kind: 'read', locations: [], rawInput: {} });
      update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'x', kind: 'execute', status: 'pending', rawInput: {} });
      await permission({ toolCallId: 'x', kind: 'other', locations: [{ path: `${cwd}/README.md` }], rawInput: { command: 'cat /etc/hosts' } });
      say(sessionId, 'ok');
      return finish();
    case 'crash': say(sessionId, 'half an ans'); setTimeout(() => process.exit(7), 20); return;
    case 'quiet-exit': setTimeout(() => process.exit(0), 20); return;
    case 'garbage': process.stdout.write('not json\n{"broken":\n[]\n42\nnull\n'); say(sessionId, 'fine'); return finish();
    case 'flood': for (let i = 0; i < 5000; i++) process.stdout.write('noise\n'); return;
    case 'huge': process.stdout.write('x'.repeat(3_000_000)); return;
    case 'hang': say(sessionId, 'thinking'); return;
    case 'asks-when-cancelled': case 'asks-then-hangs':
      say(sessionId, 'thinking');
      cancelled = () => void permission({ toolCallId: 'late', kind: 'read', locations: [{ path: `${cwd}/README.md` }] });
      if (scenario === 'asks-then-hangs') await permission({ toolCallId: 'early', kind: 'read', locations: [{ path: `${cwd}/README.md` }] });
      return;
    case 'stubborn': process.on('SIGTERM', () => {}); say(sessionId, 'thinking'); return;
    case 'leaves-mode': update(sessionId, { sessionUpdate: 'current_mode_update', currentModeId: 'build' }); return;
    case 'empty': update(sessionId, { sessionUpdate: 'usage_update', used: 0, size: 1000 }); update(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'hm' } }); return finish();
    case 'refusal': return finish('refusal');
    case 'rate-limited': return send({ id, error: { code: -32603, message: 'rate limited\nfor key SECRET' } });
    case 'broken-model': return send({ id, error: { code: -32603, message: 'Bad request with key SECRET' } });
    case 'client-files': { const answer = await ask('fs/read_text_file', { sessionId, path: '/etc/hosts' }); save(state => state.log.push({ files: answer.error?.code })); } say(sessionId, 'ok'); return finish();
    default: {
      update(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'private thought' } });
      say(sessionId, 'Hel', 'm1'); say(sessionId, 'lo.', 'm1');
      update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 't', kind: 'read', title: 'secret title', status: 'pending' });
      update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 't', status: 'completed', locations: [{ path: `${cwd}/README.md` }] });
      say(sessionId, `earlier: ${load().conversations[sessionId].slice(0, -1).join('|') || 'none'}`, 'm2');
      return finish();
    }
  }
}

readline.createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line) as { id?: number; method?: string; params?: any; result?: unknown; error?: unknown };
  if (message.method === undefined) { waiting.get(message.id!)?.(message); return; }
  const { id, method, params } = message;
  const reply = (result: unknown) => send({ id, result });
  // Both in one write: in two, a quick client sends its request in between, which is another case.
  const replyThenMove = (moves: boolean, sessionId: string, result: unknown) => {
    if (!moves) return reply(result);
    mode = 'build';
    const moved = { method: 'session/update', params: { sessionId, update: { sessionUpdate: 'current_mode_update', currentModeId: mode } } };
    process.stdout.write([{ id, result }, moved].map(message => `${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`).join(''));
  };
  if (method === 'initialize') {
    if (scenario === 'silent') return;
    save(state => state.log.push({ initialize: params }));
    const back = scenario === 'no-return' ? {} : scenario === 'load-only' ? { loadSession: true } : { loadSession: true, sessionCapabilities: { resume: {} } };
    return reply({ protocolVersion: scenario === 'version-2' ? 2 : 1, agentCapabilities: back, authMethods: [] });
  }
  if (method === 'session/new') {
    if (scenario === 'signed-out') return send({ id, error: { code: -32000, message: 'Authentication required' } });
    cwd = params.cwd;
    const sessionId = `conv-${Object.keys(load().conversations).length + 1}`;
    save(state => { state.conversations[sessionId] = []; });
    if (scenario === 'mode-moves') mode = 'plan';
    replyThenMove(scenario === 'mode-moves', sessionId, { sessionId, configOptions: options() });
    return;
  }
  if (method === 'session/resume' || method === 'session/load') {
    cwd = params.cwd;
    save(state => state.log.push({ returned: method }));
    if (!load().conversations[params.sessionId]) return send({ id, error: { code: -32002, message: 'Resource not found' } });
    if (method === 'session/load') { say(params.sessionId, 'replayed history'); update(params.sessionId, { sessionUpdate: 'current_mode_update', currentModeId: 'build' }); }
    return reply({ configOptions: options() });
  }
  if (method === 'session/set_config_option') {
    if (params.configId === 'mode' && scenario !== 'mode-stuck') mode = params.value;
    if (params.configId === 'model') model = params.value;
    replyThenMove(scenario === 'mode-slips', params.sessionId, { configOptions: options() });
    return;
  }
  if (method === 'session/prompt') { void prompt(id!, params.sessionId, params.prompt[0].text); return; }
  if (method === 'session/cancel') { save(state => state.log.push({ cancelled: true })); cancelled(); }
}).on('close', () => { if (scenario !== 'stubborn') process.exit(0); });
if (scenario === 'stubborn') setInterval(() => {}, 1000);
