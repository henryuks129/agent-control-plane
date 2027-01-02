// One turn with an agent that speaks the Agent Client Protocol: start it,
// return to the conversation, send one request, read until the turn ends, and
// close it (ADR-0011 §2). Nothing here is about one particular agent.

import path from 'node:path';
import type { ProgramOpener } from '../../providers/open.js';
import type { RunMode } from '../../providers/registry.js';
import type { AgentLine } from '../agents.js';
import { AgentError, Connection, ConnectionError } from './connection.js';
import { approvalRequest, decideByMode, insideWorktree, onceOption, permissionAnswer, toolPaths, toolProgram, type Decide, type Decision } from './permission.js';

export interface ProtocolAgent {
  /** The program that speaks the protocol, when it is not the agent's usual one. */
  binary?: string;
  /** Arguments that start the agent as a protocol server. */
  args: string[];
  /** The mode its maker documents as making no changes. Without one, only edits are offered. */
  askMode?: string;
  /** Its documented mode for edits. Without one it stays in the mode it starts in, which its maker documents as asking first. */
  editMode?: string;
}

export interface ProtocolTurn {
  /** The agent's name, for messages. */
  name: string;
  binary: string;
  /** The session's worktree. */
  cwd: string;
  mode: RunMode;
  model?: string;
  prompt: string;
  /** The conversation to return to. Without one, the turn starts one. */
  conversationId?: string;
  timeoutMs: number;
  /** Answers the agent when it asks before using a tool. Without it, the thread's mode decides. */
  decide?: Decide;
  onEvent(event: AgentLine): void;
  onSpawn?(pid: number): void;
}

export interface TurnOutcome {
  status: 'done' | 'failed' | 'timed-out' | 'missing' | 'signed-out';
  /** What went wrong, for the person. Set with `failed`. */
  reason?: string;
}

export interface ProtocolLimits {
  /** How long the agent gets to start and open the conversation. */
  startMs: number;
  /** How long it gets to end the turn once asked to cancel. */
  cancelMs: number;
  /** How long it gets to exit after each request to. */
  exitMs: number;
  /** The longest message read. Returning to a conversation can replay large tool results. */
  lineBytes: number;
}

const LIMITS: ProtocolLimits = { startMs: 120_000, cancelMs: 3000, exitMs: 3000, lineBytes: 16 * 1024 * 1024 };
const PROTOCOL_VERSION = 1;
const SIGN_IN_NEEDED = -32000;
const NOT_FOUND = -32002;

const STOPPED: Record<string, string> = {
  refusal: 'declined the request',
  max_tokens: 'reached its token limit',
  max_turn_requests: 'reached its limit of steps for one turn',
  cancelled: 'cancelled the turn',
};

/** Ends the turn with a reason for the person. */
class TurnFailure extends Error {}
class TimedOut extends Error {}

const KINDS = new Set(['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch']);
const kindName = (kind: unknown) => (typeof kind === 'string' && KINDS.has(kind) ? kind[0].toUpperCase() + kind.slice(1) : 'Tool');

/** What a tool call did: its kind and a path in the worktree, or the program it ran. Never its title or arguments. */
function describe(call: Record<string, any>, cwd: string): string {
  const program = toolProgram(call);
  if (program !== undefined) return program;
  const target = toolPaths(call).map(name => insideWorktree(cwd, name)).find(Boolean);
  return target ? `[${kindName(call.kind)}] ${target.split(path.sep).join('/')}` : `[${kindName(call.kind)}]`;
}

/** Turns updates into the session's events: message pieces are joined, and each tool is named once. */
class Updates {
  /** True once the agent has said or done something the person can see. */
  answered = false;
  /** True while the last thing in the thread is a refusal. */
  refusedLast = false;
  readonly calls = new Map<string, Record<string, any>>();
  private readonly shown = new Set<string>();
  /** The calls the agent had made when acp last refused one. */
  private beforeRefusal = new Set<string>();
  private message = '';
  private messageId: unknown;

  constructor(private readonly cwd: string, private readonly send: (event: AgentLine) => void) {}

  take(update: Record<string, any>): void {
    if (update.sessionUpdate === 'agent_message_chunk') {
      if (update.messageId !== this.messageId) this.flush();
      this.messageId = update.messageId;
      if (update.content?.type === 'text' && typeof update.content.text === 'string') this.message += update.content.text;
    } else if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
      this.flush();
      const call = this.merge(update);
      // The path or the command often comes after the call is announced, so wait for it.
      const known = call.kind === 'execute' ? toolProgram(call) !== undefined : toolPaths(call).length > 0 || call.status === 'in_progress';
      if (known || ['completed', 'failed'].includes(call.status)) this.show(call);
    }
  }

  /** The call with everything said about it so far; a permission request may give only its ID. */
  merge(call: Record<string, any>): Record<string, any> {
    const earlier: Record<string, any> = this.calls.get(String(call.toolCallId)) ?? {};
    const given = Object.fromEntries(Object.entries(call).filter(([, value]) => value !== undefined && value !== null));
    const merged: Record<string, any> = { ...earlier, ...given };
    // A later message can leave out what an earlier one said. For an approval
    // that must not hide a path, a command or a change.
    for (const list of ['locations', 'content']) if (Array.isArray(earlier[list]) && Array.isArray(given[list])) merged[list] = [...earlier[list], ...given[list]];
    if (earlier.rawInput && given.rawInput) merged.rawInput = { ...earlier.rawInput, ...given.rawInput };
    if (['edit', 'delete', 'move'].includes(earlier.kind) && ['read', 'search'].includes(given.kind)) merged.kind = earlier.kind;
    this.calls.set(String(call.toolCallId), merged);
    return merged;
  }

  /** Puts the question and its answer in the thread. A refusal is not a step the person may leave folded: it is what was not done. */
  decided(call: Record<string, any>, decision: Decision): void {
    this.flush();
    const what = describe(call, this.cwd);
    if (decision.allow) return this.emit({ text: `[allowed] ${what}`, kind: 'action' }, call);
    this.shown.add(String(call.toolCallId));
    const why = decision.reason ?? 'it was not approved';
    this.emit({ kind: 'error', text: what.startsWith('$') ? `Refused: ${what}. It was not run, because ${why}. If it was a test or a check, that has not been done.` : `Refused: ${what}. It was not done, because ${why}.` });
    this.refusedLast = true;
    this.beforeRefusal = new Set(this.calls.keys());
  }

  flush(): void {
    const text = this.message.trim();
    this.message = '';
    if (text) this.emit({ text, kind: 'message' });
  }

  private emit(event: AgentLine, call?: Record<string, any>): void {
    this.answered = true;
    // News of a call made before the refusal does not show that the agent went on.
    if (!call || !this.beforeRefusal.has(String(call.toolCallId))) this.refusedLast = false;
    this.send(event);
  }

  private show(call: Record<string, any>): void {
    const id = String(call.toolCallId);
    if (this.shown.has(id)) return;
    this.shown.add(id);
    this.emit({ text: describe(call, this.cwd), kind: 'action' }, call);
  }
}

/** What kind of error the agent reported. Its own words can hold a key or part of the request, and the reason is kept, so they are not passed on. */
function errorReason(name: string, error: AgentError): string {
  if (/rate.?limit|usage limit|quota|too many requests|\b429\b/i.test(error.message)) return `${name} reached a usage limit. Try again later, or choose another model`;
  return `${name} reported an error (code ${Number(error.code)}). Try again, or choose another model. ${name} itself may say more`;
}

interface Setting { id?: string; current: unknown; values: string[] }

/** A setting the conversation offers. Newer agents list options; older ones have a field of their own. */
function setting(state: Record<string, any>, category: 'mode' | 'model'): Setting | undefined {
  const options: Array<Record<string, any>> = Array.isArray(state.configOptions) ? state.configOptions : [];
  const option = options.find(candidate => candidate?.category === category) ?? options.find(candidate => candidate?.id === category);
  if (option) {
    const entries: Array<Record<string, any>> = Array.isArray(option.options) ? option.options : [];
    return { id: option.id, current: option.currentValue, values: entries.flatMap(entry => (Array.isArray(entry?.options) ? entry.options : [entry])).map(entry => entry?.value) };
  }
  if (category === 'mode' && Array.isArray(state.modes?.availableModes)) return { current: state.modes.currentModeId, values: state.modes.availableModes.map((mode: any) => mode?.id) };
  if (category === 'model' && Array.isArray(state.models?.availableModels)) return { current: state.models.currentModelId, values: state.models.availableModels.map((model: any) => model?.modelId) };
  return undefined;
}

async function within<T>(work: Promise<T>, ms: number, late: () => Error): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(late()), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

export async function runProtocolTurn(agent: ProtocolAgent, turn: ProtocolTurn, open: ProgramOpener, limits: Partial<ProtocolLimits> = {}): Promise<TurnOutcome> {
  const { startMs, cancelMs, exitMs, lineBytes } = { ...LIMITS, ...limits };
  const wantedMode = turn.mode === 'ask' ? agent.askMode : agent.editMode;
  // A question promises that nothing changes; see runAgent in providers/run.ts.
  if (turn.mode === 'ask' && !wantedMode) throw new Error(`${turn.name} has no read-only mode.`);

  let sessionId = turn.conversationId;
  let prompting = false;
  // The mode the agent last said it is in, since acp last asked for one. Only used until the request is sent.
  let saidMode: unknown;
  let reported = false;
  // Kept for the end of the turn: a listener must not throw inside the output handler.
  let interrupt: (error: Error) => void = () => {};
  const interrupted = new Promise<never>((_, reject) => { interrupt = error => { stop(); reject(error); }; });
  interrupted.catch(() => {});
  // From the moment the turn is being ended, nothing more is approved, however
  // long the agent then takes to stop. A question still open is answered too.
  let stopping = false;
  let stop = () => {};
  const stopped = new Promise<Decision>(resolve => { stop = () => { stopping = true; resolve({ allow: false, reason: 'the turn was being stopped' }); }; });

  const updates = new Updates(turn.cwd, event => {
    try { turn.onEvent(event); } catch (error) { interrupt(error as Error); }
  });
  /** The conversation is recorded once the agent has taken up the request; before that it holds nothing to return to. */
  const takenUp = () => {
    if (reported || !sessionId) return;
    reported = true;
    try { turn.onEvent({ sessionId }); } catch (error) { interrupt(error as Error); }
  };

  const leftAskMode = () => new TurnFailure(`${turn.name} left its read-only mode, so the turn was stopped`);

  const connection = new Connection({
    write: line => program.write(line),
    broken: error => interrupt(error),
    notification: (method, params) => {
      if (method !== 'session/update' || typeof params.update !== 'object' || !params.update) return;
      const update = params.update as Record<string, any>;
      const mode = update.sessionUpdate === 'current_mode_update' ? update.currentModeId : update.sessionUpdate === 'config_option_update' ? setting(update, 'mode')?.current : undefined;
      // Before the request is sent, the rest is the replayed history. The ID of
      // a new conversation can still be on its way through here.
      if (!prompting) { if (mode !== undefined && (sessionId === undefined || params.sessionId === sessionId)) saidMode = mode; return; }
      if (params.sessionId !== sessionId) return;
      takenUp();
      if (turn.mode === 'ask' && mode !== undefined && mode !== wantedMode) return interrupt(leftAskMode());
      updates.take(update);
    },
    request: async (method, params) => {
      if (method !== 'session/request_permission') return undefined;
      const refusal = permissionAnswer(onceOption(false, params.options));
      if (!prompting || params.sessionId !== sessionId) return refusal;
      takenUp();
      const call = updates.merge(params.toolCall ?? {});
      try {
        let decision = stopping ? await stopped : await Promise.race([(turn.decide ?? decideByMode)(approvalRequest(turn.mode, turn.cwd, call)), stopped]);
        if (stopping) {
          updates.decided(call, await stopped);
          return permissionAnswer(undefined);
        }
        const option = onceOption(decision.allow, params.options);
        if (decision.allow && option === undefined) decision = { allow: false, reason: 'the agent gave no way to allow it only this once' };
        updates.decided(call, decision);
        return permissionAnswer(option);
      } catch (error) {
        interrupt(error as Error);
        return refusal;
      }
    },
  }, lineBytes);

  const program = open(agent.binary ?? turn.binary, agent.args, { cwd: turn.cwd, onStdout: chunk => connection.receive(chunk) });
  if (program.pid !== undefined) turn.onSpawn?.(program.pid);
  let missing = false;
  const exited = program.exited.then(exit => {
    missing = exit.missing;
    connection.close(new ConnectionError(`it stopped before it finished (${exit.code === null ? 'it was ended' : `exit code ${exit.code}`})`));
  });

  const converse = async () => {
    const hello = await connection.request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'agent-control-plane', title: 'Agent Control Plane', version: '1' },
    });
    if (hello.protocolVersion !== PROTOCOL_VERSION) throw new TurnFailure(`${turn.name} speaks version ${Number(hello.protocolVersion)} of the Agent Client Protocol, and acp speaks version ${PROTOCOL_VERSION}`);

    const where = { cwd: turn.cwd, mcpServers: [] };
    let state: Record<string, any>;
    if (sessionId === undefined) {
      state = await connection.request('session/new', where);
      if (typeof state.sessionId !== 'string' || !state.sessionId) throw new TurnFailure(`${turn.name} did not give its conversation an ID`);
      sessionId = state.sessionId;
    } else {
      const can = hello.agentCapabilities ?? {};
      const method = can.sessionCapabilities?.resume ? 'session/resume' : can.loadSession === true ? 'session/load' : undefined;
      if (!method) throw new TurnFailure(`${turn.name} cannot return to an earlier conversation. Start a new thread`);
      try {
        state = await connection.request(method, { sessionId, ...where });
      } catch (error) {
        if (error instanceof AgentError && error.code === NOT_FOUND) throw new TurnFailure(`${turn.name} no longer has this conversation. Start a new thread`);
        throw error;
      }
    }

    const choose = async (category: 'mode' | 'model', value: string, refusal: string) => {
      const offered = setting(state, category);
      if (!offered?.values.includes(value)) throw new TurnFailure(refusal);
      if (category === 'mode') {
        // The replayed history can hold an old mode, so a different one is not a fault yet: it is asked for again.
        if (offered.current === value && (saidMode === undefined || saidMode === value)) return;
        saidMode = undefined;
      } else if (offered.current === value) return;
      if (offered.id === undefined) {
        // This older request answers with nothing; its success is the confirmation.
        await connection.request(category === 'mode' ? 'session/set_mode' : 'session/set_model', { sessionId, [category === 'mode' ? 'modeId' : 'modelId']: value });
      } else {
        state = { ...state, ...await connection.request('session/set_config_option', { sessionId, configId: offered.id, value }) };
        if (setting(state, category)?.current !== value) throw new TurnFailure(refusal);
      }
    };
    if (turn.model) await choose('model', turn.model, `${turn.name} does not offer the model ${turn.model}`);
    // Last, so nothing set after it can change what the agent may do.
    if (wantedMode) await choose('mode', wantedMode, `${turn.name} could not be put in its "${wantedMode}" mode, so the request was not sent`);
  };

  const sendRequest = async (): Promise<TurnOutcome> => {
    prompting = true;
    const { stopReason } = await connection.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: turn.prompt }] });
    takenUp();
    updates.flush();
    // Some agents end the turn normally when their model could not be reached.
    if (stopReason === 'end_turn' && !updates.answered) return { status: 'failed', reason: `${turn.name} ended the turn without an answer. Its model may be unavailable, or its sign-in may have expired: try another model, or sign in again` };
    // OpenCode and Kilo Code end their turn at a refusal and report a normal
    // end. The work is not done, and a queue must not go on as if it were.
    if (stopReason === 'end_turn' && updates.refusedLast) return { status: 'failed', reason: `${turn.name} stopped when acp refused something it asked to do, which the thread shows. Tell it how to go on without it, or allow it in ${turn.name}'s own settings` };
    if (stopReason === 'end_turn') return { status: 'done' };
    return { status: 'failed', reason: `${turn.name} ${STOPPED[stopReason] ?? 'ended the turn without finishing'}` };
  };

  const startedAt = Date.now();
  try {
    await within(Promise.race([converse(), interrupted]), Math.min(startMs, turn.timeoutMs), () => new TurnFailure(`${turn.name} did not answer when it was started`));
    if (turn.mode === 'ask' && saidMode !== undefined && saidMode !== wantedMode) throw leftAskMode();
    const request = sendRequest();
    try {
      return await within(Promise.race([request, interrupted]), Math.max(0, turn.timeoutMs - (Date.now() - startedAt)), () => new TimedOut());
    } catch (error) {
      stop();
      // Given a moment to stop cleanly, so it can keep what it has done so far.
      if (error instanceof TimedOut || error instanceof TurnFailure) {
        connection.notify('session/cancel', { sessionId });
        await within(request, cancelMs, () => new TimedOut()).catch(() => {});
      }
      request.catch(() => {});
      throw error;
    }
  } catch (error) {
    if (missing) return { status: 'missing' };
    if (error instanceof TimedOut) return { status: 'timed-out' };
    if (error instanceof AgentError) return error.code === SIGN_IN_NEEDED ? { status: 'signed-out' } : { status: 'failed', reason: errorReason(turn.name, error) };
    if (error instanceof TurnFailure) return { status: 'failed', reason: error.message };
    if (error instanceof ConnectionError) return { status: 'failed', reason: `${turn.name} failed: ${error.message}` };
    throw error;
  } finally {
    stop();
    updates.flush();
    // Asked to finish, then to stop, then forced. The worker checks afterwards
    // that nothing the agent started is left.
    for (const end of [() => program.closeInput(), () => program.stop(), () => program.stop(true)]) {
      end();
      if (await Promise.race([exited.then(() => true), new Promise<false>(resolve => setTimeout(resolve, exitMs, false))])) break;
    }
  }
}
