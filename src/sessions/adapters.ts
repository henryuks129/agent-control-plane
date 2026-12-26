// Which agents can hold a conversation, and how (ADR-0011). The worker runs
// every turn through `ConversationAdapter` and knows no agent by name:
// supporting another one means adding its entry to CONVERSATIONS.

import type { CommandRunner } from '../providers/detect.js';
import type { ProgramOpener } from '../providers/open.js';
import { agentById, type AgentDefinition, type AgentId, type RunMode } from '../providers/registry.js';
import { SIGN_IN_REFUSED } from '../providers/run.js';
import { newAgentSessionId, readAgentEvents, sessionTurnArgs, type AgentLine } from './agents.js';
import type { Decide } from './protocol/permission.js';
import { runProtocolTurn, type ProtocolAgent } from './protocol/turn.js';

export interface AdapterTurn {
  mode: RunMode;
  /** The session's worktree. */
  cwd: string;
  model?: string;
  prompt: string;
  /** The agent's own conversation. Without one, the turn starts one. */
  conversationId?: string;
  minutes: number;
  onEvent(event: AgentLine): void;
  onSpawn(pid: number): void;
}

export interface AdapterResult {
  exitCode: number | null;
  status: 'done' | 'needs you';
  /** Why the person is needed. */
  reason?: string;
  /** The conversation, when it is only certain to exist now that the turn is over. */
  conversationId?: string;
}

export interface AdapterDeps {
  run: CommandRunner;
  open: ProgramOpener;
  /** Answers an agent that asks before using a tool; see protocol/permission.ts. Without it, the thread's mode decides. */
  decide?: Decide;
}

export interface ConversationAdapter {
  /** True when a turn is several messages between tool calls, and the checkpoint should keep them all. */
  joinMessages: boolean;
  turn(turn: AdapterTurn, deps: AdapterDeps): Promise<AdapterResult>;
}

type Conversation =
  /** Starts a process per turn that prints what it does; see agents.ts. */
  | { by: 'lines'; joinMessages: boolean }
  /** Speaks the Agent Client Protocol; see protocol/turn.ts. */
  | { by: 'protocol'; agent: ProtocolAgent; notYetTried?: true };

// Commands and modes are the ones each maker documents. `notYetTried` goes
// once the real agent has finished a turn on the maintainer's computer.
const CONVERSATIONS: Partial<Record<AgentId, Conversation>> = {
  claude: { by: 'lines', joinMessages: true },
  codex: { by: 'lines', joinMessages: false },
  opencode: { by: 'protocol', agent: { args: ['acp'], askMode: 'plan', editMode: 'build' } },
  gemini: { by: 'protocol', agent: { args: ['--acp'], askMode: 'plan', editMode: 'autoEdit' }, notYetTried: true },
  // Qwen Code offers its `plan` mode only outside the protocol.
  qwen: { by: 'protocol', agent: { args: ['--acp'], editMode: 'acceptEdits' }, notYetTried: true },
  copilot: { by: 'protocol', agent: { args: ['--acp', '--stdio'] }, notYetTried: true },
  cline: { by: 'protocol', agent: { args: ['--acp'], askMode: 'plan', editMode: 'act' }, notYetTried: true },
  goose: { by: 'protocol', agent: { args: ['acp'], editMode: 'approve' }, notYetTried: true },
  // Grok Build has an `ask` mode, but nothing says it cannot change files.
  grok: { by: 'protocol', agent: { args: ['agent', 'stdio'] }, notYetTried: true },
  kilo: { by: 'protocol', agent: { args: ['acp'], askMode: 'ask', editMode: 'code' } },
  kimi: { by: 'protocol', agent: { args: ['acp'], askMode: 'plan', editMode: 'default' }, notYetTried: true },
  vibe: { by: 'protocol', agent: { binary: 'vibe-acp', args: [], editMode: 'accept-edits' }, notYetTried: true },
};

/** The agents a session may use, in the order they are defined. */
export const SESSION_AGENTS = Object.keys(CONVERSATIONS) as AgentId[];

/** Whether the agent can hold a conversation in this mode. One with no read-only mode is never offered "ask". */
export function canConverse(id: AgentId, mode: RunMode): boolean {
  const conversation = CONVERSATIONS[id];
  if (!conversation) return false;
  return mode === 'edit' || (conversation.by === 'protocol' ? conversation.agent.askMode !== undefined : agentById(id)!.readOnly);
}

/** True when nobody has finished a real turn with this agent through acp yet, so the person can be told. */
export function notYetTried(id: AgentId): boolean {
  const conversation = CONVERSATIONS[id];
  return conversation?.by === 'protocol' && conversation.notYetTried === true;
}

const needsYou = (reason: string, exitCode: number | null = null): AdapterResult => ({ exitCode, status: 'needs you', reason });
const notInstalled = (agent: AgentDefinition) => needsYou(`${agent.name} is not installed. To install it, run: ${agent.install}`);
const signInRefused = (agent: AgentDefinition, exitCode: number | null = null) => needsYou(`${agent.name}'s sign-in was refused. Sign in again with: acp connect ${agent.id} --again`, exitCode);
const outOfTime = (agent: AgentDefinition, minutes: number) => needsYou(`${agent.name} ran out of time after ${minutes} minutes. Its work so far is kept in the worktree`);

function linesAdapter(agent: AgentDefinition, joinMessages: boolean): ConversationAdapter {
  return {
    joinMessages,
    async turn(turn, deps) {
      const firstTurn = turn.conversationId === undefined;
      const chosen = firstTurn ? newAgentSessionId(agent.id) : undefined;
      let pending = '';
      // A failure while reading would happen outside this function's await. It
      // is kept and thrown once the agent has ended, so the turn is marked as
      // needing the person instead of staying "working".
      let failure: { error: unknown } | undefined;
      const read = (line: string) => {
        for (const event of readAgentEvents(agent.id, line)) {
          // An ID acp chose is only certain once the turn has gone through,
          // although the agent's first event repeats it.
          if (event.sessionId && chosen) { if (event.text !== undefined) turn.onEvent({ ...event, sessionId: undefined }); } else turn.onEvent(event);
        }
      };
      const args = sessionTurnArgs(agent.id, { mode: turn.mode, cwd: turn.cwd, model: turn.model, agentSessionId: turn.conversationId ?? chosen, firstTurn });
      const result = await deps.run(agent.binary, args, {
        cwd: turn.cwd,
        onSpawn: turn.onSpawn,
        timeoutMs: turn.minutes * 60_000,
        input: turn.prompt,
        // Pieces of output do not end on line breaks, so the last part of each
        // piece waits for the rest of its line.
        onStdout: chunk => {
          if (failure) return;
          try {
            const lines = (pending + chunk).split('\n');
            pending = lines.pop()!;
            lines.forEach(read);
          } catch (error) {
            failure = { error };
          }
        },
      });
      if (failure) throw failure.error;
      if (pending) read(pending);

      if (result.refused) return needsYou(`${agent.name} was not started: ${result.refused}`, result.code);
      if (result.missing) return notInstalled(agent);
      if (result.timedOut) return outOfTime(agent, turn.minutes);
      if (result.code !== 0) return SIGN_IN_REFUSED.test(`${result.stdout}\n${result.stderr}`) ? signInRefused(agent, result.code) : needsYou(`${agent.name} exited with code ${result.code}`, result.code);
      return { exitCode: 0, status: 'done', ...(chosen ? { conversationId: chosen } : {}) };
    },
  };
}

function protocolAdapter(agent: AgentDefinition, protocol: ProtocolAgent): ConversationAdapter {
  return {
    joinMessages: true,
    async turn(turn, deps) {
      const outcome = await runProtocolTurn(protocol, { ...turn, name: agent.name, binary: agent.binary, timeoutMs: turn.minutes * 60_000, decide: deps.decide }, deps.open);
      switch (outcome.status) {
        case 'done': return { exitCode: 0, status: 'done' };
        case 'missing': return notInstalled(agent);
        case 'signed-out': return signInRefused(agent);
        case 'timed-out': return outOfTime(agent, turn.minutes);
        case 'failed': return needsYou(outcome.reason ?? `${agent.name} did not finish`);
      }
    },
  };
}

export function conversationFor(id: AgentId): ConversationAdapter {
  const agent = agentById(id);
  const conversation = CONVERSATIONS[id];
  if (!agent || !conversation) throw new Error(`${agent?.name ?? id} cannot hold a conversation in acp yet`);
  return conversation.by === 'protocol' ? protocolAdapter(agent, conversation.agent) : linesAdapter(agent, conversation.joinMessages);
}
