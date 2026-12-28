// How an agent asks the person something (ADR-0009 §10).
//
// The agents run without a terminal, where their own question tools have
// nobody to ask. ACP gives each turn one MCP tool instead. It records the
// question and tells the agent to end its turn; the answer is the next turn
// of the same conversation, so nothing has to stay running meanwhile.

import { redactSecrets } from '../memory/agents-file.js';
import type { Tool } from '../mcp/server.js';
import type { AgentId } from '../providers/registry.js';
import { MAX_QUESTIONS, type Question } from './question-store.js';
import { SessionStore } from './store.js';

const MAX_CHOICES = 4;
const MAX_QUESTION = 2000;
const MAX_CHOICE = 200;

/** Not "acp": the person may have given their agent acp's own server under that name. */
const SERVER = 'acp_session';

/** The turn a tool was started for. */
export interface AskedBy { dataDir: string; sessionId: string; turn: number; launch: string }

/** How to start the tool's process. */
export interface AskTool { command: string; args: string[]; env?: Record<string, string> }

// Escape codes could rewrite what a terminal shows, and direction marks what a page shows.
// Whole codes go first: letters left of one would join the next word and hide a key from the secret scan.
const CONTROL = /\u001b\[[0-9;?]*[A-Za-z]|[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;

function cleaned(value: unknown, limit: number, what: string): string {
  const text = typeof value === 'string' ? value.replace(CONTROL, '').trim() : '';
  if (!text) throw new Error(`Every ${what} needs its text.`);
  if (text.length > limit) throw new Error(`Keep every ${what} under ${limit} characters.`);
  return redactSecrets(text).text;
}

function readQuestions(value: unknown): Question[] {
  if (!Array.isArray(value) || value.length === 0) throw new Error('"questions" must be a list with at least one question.');
  if (value.length > MAX_QUESTIONS) throw new Error(`Ask at most ${MAX_QUESTIONS} questions in one turn.`);
  return value.map((item: { question?: unknown; choices?: unknown } | null) => {
    const choices = item?.choices ?? [];
    if (!Array.isArray(choices) || choices.length > MAX_CHOICES) throw new Error(`Offer at most ${MAX_CHOICES} choices for a question.`);
    return { question: cleaned(item?.question, MAX_QUESTION, 'question'), choices: [...new Set(choices.map(choice => cleaned(choice, MAX_CHOICE, 'choice')))] };
  });
}

export function askTool(by: AskedBy): Tool {
  return {
    name: 'ask_user',
    description: 'Ask the person you work for, when you need a decision or a fact only they can give. Ask everything you need in one call, then end your turn at once: their answer arrives as the next message. Do not use it for what you can find out yourself. Never include keys, passwords or tokens.',
    inputSchema: {
      type: 'object',
      properties: {
        questions: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_QUESTIONS,
          items: {
            type: 'object',
            properties: {
              question: { type: 'string', maxLength: MAX_QUESTION, description: 'The question, in plain text.' },
              choices: { type: 'array', maxItems: MAX_CHOICES, items: { type: 'string', maxLength: MAX_CHOICE }, description: 'Optional: likely answers to pick from. They can always answer in their own words.' },
            },
            required: ['question'],
          },
        },
      },
      required: ['questions'],
    },
    run(args) {
      const questions = readQuestions(args.questions);
      const store = new SessionStore(by.dataDir);
      try { store.ask(by.sessionId, by.turn, by.launch, questions); } finally { store.close(); }
      return 'The person has been asked. End your turn now, without guessing the answer: it arrives as the next message.';
    },
  };
}

/**
 * Sent with the request that starts a conversation. The tool's description is
 * not enough: an agent asks in its reply, which ends the turn as done, or with
 * a question tool of its own that reports success with nobody there. Codex
 * 0.160.0 is told by its built-in instructions to use the two named here.
 */
export const ASK_NOTE = `# Asking the person
Nobody reads along while you work. When you need a decision or a fact only the person can give, call the ask_user tool of the ${SERVER} MCP server with everything you need to know, then end your turn: their answer is the next message. A question in your reply does not wait for an answer, and no other tool reaches them (not request_user_input_async or send_user_message_async either).
`;

export interface AskSetup {
  args: string[];
  env?: Record<string, string>;
  /** What to write to `configFile` before the agent starts. */
  config?: string;
}

// An argument holding one of these stops a Windows .cmd program from starting (src/process/launch.ts).
const UNSAFE_ON_WINDOWS = /["%!^\r\n]/;

/**
 * What gives `agent` the tool for one turn, without touching the person's own
 * settings; undefined when it cannot be given safely. The agent then runs
 * without it: a missing question is better than a turn that does not start.
 */
export function askSetup(agent: AgentId, tool: AskTool, at: { configFile: string; platform: NodeJS.Platform; env: NodeJS.ProcessEnv }): AskSetup | undefined {
  const { command, args, env } = tool;
  const passes = (...values: string[]) => at.platform !== 'win32' || !values.some(value => UNSAFE_ON_WINDOWS.test(value));

  if (agent === 'claude') {
    if (!passes(at.configFile)) return undefined;
    // In a file, because JSON is full of the quotes Windows cannot pass. Its
    // own question tool has nobody to ask here, so it would only be tried in vain.
    return { args: ['--mcp-config', at.configFile, '--allowedTools', `mcp__${SERVER}__ask_user`, '--disallowedTools', 'AskUserQuestion'], config: JSON.stringify({ mcpServers: { [SERVER]: { command, args, env } } }) };
  }
  if (agent === 'codex') {
    // TOML's single quotes take everything literally, Windows paths included, but cannot hold one themselves.
    const values = [command, ...args, ...Object.values(env ?? {})];
    if (values.some(value => value.includes("'")) || !passes(...values)) return undefined;
    // Without the approval mode a run that nobody can approve refuses the call.
    const settings = [`command='${command}'`, `args=[${args.map(value => `'${value}'`).join(',')}]`, "tools.ask_user.approval_mode='approve'",
      ...(env ? [`env={${Object.entries(env).map(([key, value]) => `${key}='${value}'`).join(',')}}`] : [])];
    return { args: settings.flatMap(setting => ['-c', `mcp_servers.${SERVER}.${setting}`]) };
  }
  if (agent === 'opencode') {
    let config: Record<string, unknown> = {};
    try { config = at.env.OPENCODE_CONFIG_CONTENT ? JSON.parse(at.env.OPENCODE_CONFIG_CONTENT) : {}; } catch { return undefined; }
    const mcp = { ...(config.mcp as object | undefined), [SERVER]: { type: 'local', command: [command, ...args], environment: env } };
    return { args: [], env: { OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...config, mcp }) } };
  }
  return undefined;
}
