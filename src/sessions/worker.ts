// Runs one turn of a session: the work done by the background worker that
// `acp new` and `acp send` start (`acp sessions:work <id>`).
//
// The worker owns nothing the person needs while it runs: the session's
// status is in the database and its output in a log file, so the terminal
// that started it can close, and `acp follow` can read along from anywhere.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { attachSkills, availableSkills, loadDesignSetting, selectSkills, skillsNote } from '../design/skills.js';
import { detectDesignTask } from '../design/detect.js';
import { renderBundle, resolveMemory } from '../memory/resolve.js';
import { loadProjectMemory, loadUserMemory } from '../memory/store.js';
import type { CommandRunner } from '../providers/detect.js';
import { agentById } from '../providers/registry.js';
import { composePrompt, defaultTimeoutMinutes, SIGN_IN_REFUSED } from '../providers/run.js';
import { agentErrorDetail, newAgentSessionId, readAgentEvents, sessionTurnArgs } from './agents.js';
import { ASK_NOTE, askSetup, type AskTool } from './ask.js';
import { checkpointMessage, nextStep, shorten, type SessionCheckpoint } from './checkpoint.js';
import { SessionStore, type Session, type SessionStatus } from './store.js';

const exec = promisify(execFile);
const GIT_TIMEOUT_MS = 30_000;

export function outputFile(dataDir: string, sessionId: string): string {
  return path.join(dataDir, 'sessions', sessionId, 'output.log');
}

function append(file: string, text: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, text);
}

/**
 * The same turn as structured events, one JSON object per line, beside the
 * readable log. The app streams these: the log stays the person's terminal
 * view, and nothing has to guess which of its lines was a command.
 */
export function eventsFile(dataDir: string, sessionId: string): string {
  return path.join(dataDir, 'sessions', sessionId, 'events.jsonl');
}

export interface SessionEvent {
  /** The event's place in the session's log, from 1. */
  seq: number;
  turn: number;
  kind: 'request' | 'message' | 'action' | 'error' | 'status';
  text: string;
  at: string;
  status?: SessionStatus;
}

/** Events after `afterSeq`, in order. A torn last line (still being written) is left for the next read. */
export function readEvents(dataDir: string, sessionId: string, afterSeq: number): SessionEvent[] {
  let text: string;
  try { text = fs.readFileSync(eventsFile(dataDir, sessionId), 'utf8'); } catch { return []; }
  const events: SessionEvent[] = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    try {
      const event = JSON.parse(line) as SessionEvent;
      if (event.seq > afterSeq) events.push(event);
    } catch { /* a line still being written */ }
  }
  return events;
}

/** Appends events for one turn. Only one worker runs a session's turn at a time, so it owns the numbering. */
function eventWriter(dataDir: string, sessionId: string, turn: number) {
  const file = eventsFile(dataDir, sessionId);
  let seq = readEvents(dataDir, sessionId, 0).at(-1)?.seq ?? 0;
  // A worker that died mid-write leaves a torn last line. End it, so the next
  // event is a line of its own; readEvents skips the torn one.
  try {
    const size = fs.statSync(file).size;
    if (size > 0) {
      const last = Buffer.alloc(1);
      const handle = fs.openSync(file, 'r');
      try { fs.readSync(handle, last, 0, 1, size - 1); } finally { fs.closeSync(handle); }
      if (last[0] !== 0x0a) fs.appendFileSync(file, '\n');
    }
  } catch { /* no log yet */ }
  return (kind: SessionEvent['kind'], text: string, status?: SessionStatus) => {
    const event: SessionEvent = { seq: ++seq, turn, kind, text, at: new Date().toISOString(), ...(status ? { status } : {}) };
    append(file, `${JSON.stringify(event)}\n`);
  };
}

/**
 * What the agent is sent. A turn that starts a new agent conversation gets
 * ACP's memory, as a run does. A follow-up gets only the new message: the
 * agent already holds the earlier turns, so sending them again would only
 * spend tokens (ADR-0002).
 */
async function promptFor(session: Session, dataDir: string, request: string, earlier: string[], canAsk: boolean): Promise<string> {
  const memory = renderBundle(resolveMemory({
    project: loadProjectMemory(session.project),
    user: loadUserMemory(dataDir),
    files: session.files,
    request,
  }));
  // Design work gets the shipped design skills, as in `acp run` (ADR-0008 §9k).
  const isDesign = detectDesignTask({ files: session.files, request }).design;
  const wanted = isDesign ? selectSkills(availableSkills(session.project), request, loadDesignSetting(session.project)) : [];
  const { attached } = await attachSkills(session.worktree, wanted);
  const note = skillsNote(wanted.filter(skill => attached.includes(skill.name)));
  // A conversation started again (the first failed to begin, or the thread
  // moved to another agent) still needs to know what was asked before.
  // Not that the work is here: an older ACP let OpenCode edit the project instead.
  const history = earlier.length ? `# Earlier requests in this session\nACP has not checked that their changes are in this worktree: look before you build on them.\n${earlier.map((text, i) => `${i + 1}. ${text}`).join('\n')}\n` : '';
  return composePrompt(request, [memory, note, canAsk ? ASK_NOTE : '', history].filter(Boolean).join('\n'));
}

export async function gitState(session: Session, inspect: (args: string[]) => Promise<string> = async args => (await exec('git', args, { cwd: session.worktree, timeout: GIT_TIMEOUT_MS })).stdout): Promise<{ changed: string[]; commits: number; gitInspection: { changed: boolean; commits: boolean } }> {
  // Independent measurements: one unavailable command must not erase the other.
  const [status, count, committed] = await Promise.allSettled([
    inspect(['status', '--porcelain', '-uall']),
    inspect(['rev-list', '--count', 'HEAD', '^' + session.base]),
    // Every path that differs from the base, committed or not; ACP's private inputs never count.
    inspect(['diff', '--name-only', '-z', session.base, '--', '.', ':(exclude).acp/local/**']),
  ]);
  const commits = count.status === 'fulfilled' ? Number(count.value.trim()) : NaN;
  const untracked = status.status === 'fulfilled' ? status.value.split('\n').filter(line => line.startsWith('?? ')).map(line => line.slice(3)) : [];
  const changed = status.status === 'fulfilled' && committed.status === 'fulfilled'
    ? [...new Set([...committed.value.split('\0').filter(Boolean), ...untracked])].sort()
    : status.status === 'fulfilled' ? status.value.split('\n').filter(Boolean).map(line => line.slice(3)).sort() : [];
  return {
    changed,
    commits: Number.isFinite(commits) ? commits : 0,
    // Without the diff from the base, the working tree's paths are only part of the change.
    gitInspection: { changed: status.status === 'fulfilled' && committed.status === 'fulfilled', commits: Number.isFinite(commits) },
  };
}

export interface TurnDeps {
  run: CommandRunner;
  /**
   * Resolves true once the agent (`agent`, when known) and anything it
   * started have exited, false when that cannot be confirmed. Without it the
   * agent's own exit is taken as the end.
   */
  settle?: (agent?: number) => Promise<boolean>;
  /** How long to wait before asking `settle` again, in ms. */
  settleRetryMs?: number;
  /** How long `settle` may take before the log says what is being waited for, in ms. */
  settleNoteMs?: number;
  /** How to start the tool the agent asks the person with. Without it, the agent has none. */
  askTool?: (sessionId: string, turn: number, launch: string) => AskTool | undefined | Promise<AskTool | undefined>;
}

const SETTLE_TRIES = 3;

/**
 * Asks a few times: a process listing that could not be read once (a busy
 * computer) usually can a moment later.
 */
async function settled(deps: TurnDeps, log: string, agent?: number): Promise<boolean> {
  if (!deps.settle) return true;
  // Said while it goes on: the worker may wait for as long as it takes.
  const note = setTimeout(() => { try { append(log, '\n· waiting for the agent, or something it started, to exit; ACP keeps checking\n'); } catch { /* Only a note. */ } }, deps.settleNoteMs ?? 15_000);
  try {
    for (let tries = 1; ; tries++) {
      if (await deps.settle(agent)) return true;
      if (tries >= SETTLE_TRIES) return false;
      await new Promise(resolve => setTimeout(resolve, deps.settleRetryMs ?? 2000));
    }
  } finally {
    clearTimeout(note);
  }
}

export async function runTurn(where: { dataDir: string }, sessionId: string, deps: TurnDeps, expectedTurn?: number, expectedLaunch?: string): Promise<void> {
  const store = new SessionStore(where.dataDir);
  try {
    const session = store.get(sessionId);
    // Stopped before the worker got going: the agent is not started at all.
    if (!session || session.status !== 'working' || (expectedTurn !== undefined && session.turns !== expectedTurn)) return;
    if (expectedLaunch !== undefined && session.launch !== expectedLaunch) return;
    const turns = store.turns(sessionId);
    const turn = turns.at(-1)!;
    if (turn.endedAt) return;
    // A stop asked for before this worker got going: end the turn without
    // starting the agent.
    if (session.stopping === turn.n) { store.stop(sessionId, turn.n); return; }
    // Recorded as this turn's worker before anything else, so the turn is not
    // released as one whose launcher died. Refused when it was released.
    if (!store.adopt(sessionId, turn.n, process.pid, session.launch)) return;
    const log = outputFile(where.dataDir, sessionId);
    let emit: ReturnType<typeof eventWriter> | undefined;
    let tool: AskTool | undefined;
    // Until then no agent can have read the request, whatever goes wrong.
    let started = false;
    const run: CommandRunner = (...call) => { started = true; return deps.run(...call); };

    try {
      emit = eventWriter(where.dataDir, sessionId, turn.n);
      append(log, `${turn.n > 1 ? '\n' : ''}> ${turn.request}\n\n`);
      emit('request', turn.request);
      tool = session.launch ? await deps.askTool?.(session.id, turn.n, session.launch) : undefined;
      await work(store, session, turn.n, turn.request, turns.slice(0, -1).map(earlier => earlier.request), where.dataDir, log, emit, { ...deps, run }, tool);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const notStarted = started ? {} : { notStarted: true as const };
      if (store.turnOpen(sessionId, turn.n)) {
        const checkpoint: SessionCheckpoint = { session: session.id, name: session.name, agent: session.agent, model: session.model, agentSessionId: store.get(sessionId)?.agentSessionId, turn: turn.n, status: 'needs you', goal: turns[0].request, lastRequest: turn.request, worktree: session.worktree, branch: session.branch, changed: [], commits: 0, gitInspection: { changed: false, commits: false }, lastMessage: '', next: nextStep('needs you', reason), at: new Date().toISOString() };
        // Kept, so the outcome is not lost if exit cannot be confirmed here.
        if (deps.settle) store.holdResult(sessionId, turn.n, { exitCode: null, status: 'needs you', reason, checkpoint, ...notStarted });
        if (!(await settled(deps, log))) return;
        const ended = store.finishTurn(sessionId, turn.n, { exitCode: null, status: 'needs you', reason, checkpoint: { ...checkpoint, ...(await gitState(session)) }, ...notStarted });
        if (ended) { try { emit?.('status', ended.reason ?? ended.status, ended.status); append(log, `\n· ${ended.status}${ended.reason ? `: ${ended.reason}` : ''}\n`); } catch { /* The recorded outcome stands if its log cannot be written. */ } }

      }

    } finally {
      if (tool && 'url' in tool) tool.close?.();
    }
  } finally {
    store.close();
  }
}

async function work(store: SessionStore, session: Session, n: number, request: string, earlier: string[], dataDir: string, log: string, emit: ReturnType<typeof eventWriter>, deps: TurnDeps, tool: AskTool | undefined) {
  const agent = agentById(session.agent)!;
  // No conversation yet: this turn starts one. Claude Code takes an ID chosen
  // here; it is recorded once the turn shows the conversation exists.
  const firstTurn = !session.agentSessionId;
  const chosenId = firstTurn ? newAgentSessionId(session.agent) : session.agentSessionId;
  const configFile = path.resolve(dataDir, 'sessions', session.id, 'ask-tool.json');
  const ask = tool ? askSetup(session.agent, tool, { configFile, platform: process.platform, env: process.env }) : undefined;
  const prompt = firstTurn ? await promptFor(session, dataDir, request, earlier, ask !== undefined) : request;
  const minutes = session.timeoutMinutes ?? defaultTimeoutMinutes(session.mode);

  let reported = session.agentSessionId;
  let messages: string[] = [];
  let latest = '';
  let pending = '';
  // A failure inside the output handler would happen outside this function's
  // await. It is kept and thrown once the agent has ended, so the turn is
  // marked as needing the person instead of staying "working".
  let readFailure: { error: unknown } | undefined;
  const read = (line: string) => {
    for (const event of readAgentEvents(session.agent, line)) {
      // Claude Code's ID is the one ACP chose; it is recorded only once a turn
      // has gone through (below), even though its first event repeats it.
      if (event.sessionId && session.agent !== 'claude' && event.sessionId !== reported && store.turnOpen(session.id, n)) {
        reported = event.sessionId;
        store.setAgentSessionId(session.id, event.sessionId);
      }
      // Claude Code reports a failure as a message and again as the turn's result: show it once.
      if (event.kind === 'error' && event.text === `error: ${latest}`) continue;
      if (event.text !== undefined) {
        append(log, `${event.text}\n`);
        emit(event.kind ?? 'message', event.text);
        if (event.kind === 'message') {
          latest = event.text;
          // Claude Code's turn is several messages between tool calls; the
          // checkpoint keeps all of them, as a summary would.
          messages = session.agent === 'claude' ? [...messages, event.text] : [event.text];
        }
      }

    }
  };

  // Building the prompt takes a moment; a stop asked for meanwhile means the
  // agent is not started at all.
  if (store.get(session.id)?.stopping === n) { store.stop(session.id, n); return; }
  if (!store.turnOpen(session.id, n)) return;

  if (ask?.config) fs.writeFileSync(configFile, ask.config);
  if (firstTurn && chosenId) store.chooseSessionId(session.id, n, chosenId);

  let agentPid: number | undefined;
  const result = await deps.run(agent.binary, sessionTurnArgs(session.agent, { mode: session.mode, cwd: session.worktree, model: session.model, agentSessionId: chosenId, firstTurn, extra: ask?.args }), {
    cwd: session.worktree,
    env: ask?.env,
    onSpawn: pid => { agentPid = pid; },
    timeoutMs: minutes * 60_000,
    input: prompt,
    // Pieces of output do not end on line breaks, so the last part of each
    // piece waits for the rest of its line.
    onStdout: chunk => {
      if (readFailure) return;
      try {
        const lines = (pending + chunk).split('\n');
        pending = lines.pop()!;
        lines.forEach(read);
      } catch (error) {
        readFailure = { error };
      }
    },
  }).finally(() => { if (ask?.config) fs.rmSync(configFile, { force: true }); });
  if (readFailure) throw readFailure.error;
  if (pending) read(pending);

  let status: Exclude<SessionStatus, 'working'> = 'done';
  let reason: string | undefined;
  if (result.refused) {
    status = 'needs you';
    reason = `${agent.name} was not started: ${result.refused}`;
  } else if (result.missing) {
    status = 'needs you';
    reason = `${agent.name} is not installed. To install it, run: ${agent.install}`;
  } else if (result.cannotRun) {
    status = 'needs you';
    reason = `${agent.name} could not be started: ${result.cannotRun}`;
  } else if (result.timedOut) {
    status = 'needs you';
    reason = `${agent.name} ran out of time after ${minutes} minutes. Its work so far is kept in the worktree`;
  } else if (result.code !== 0) {
    status = 'needs you';
    const detail = agentErrorDetail(session.agent, result.stderr);
    if (detail) { append(log, `error: ${detail}\n`); emit('error', detail); }
    reason = SIGN_IN_REFUSED.test(`${result.stdout}\n${result.stderr}`)
      ? `${agent.name}'s sign-in was refused. Sign in again with: acp connect ${agent.id} --again`
      : detail ? `${agent.name} stopped: ${detail}` : `${agent.name} exited with code ${result.code}`;
  }
  // Claude Code's conversation exists once a turn has gone through. One that
  // asked is recorded already, by the question (SessionStore.ask).
  if (session.agent === 'claude' && firstTurn && status === 'done' && chosenId && store.turnOpen(session.id, n)) store.setAgentSessionId(session.id, chosenId);
  const agentSessionId = session.agent === 'claude' ? (status === 'done' ? chosenId : store.get(session.id)?.agentSessionId) : reported;

  const goal = earlier[0] ?? request;
  // Measured once the agent is confirmed gone; until then, unmeasured.
  const checkpoint: SessionCheckpoint = {
    session: session.id,
    name: session.name,
    agent: session.agent,
    model: session.model,
    agentSessionId,
    turn: n,
    status,
    goal,
    lastRequest: request,
    worktree: session.worktree,
    branch: session.branch,
    changed: [],
    commits: 0,
    gitInspection: { changed: false, commits: false },
    lastMessage: checkpointMessage(messages),
    next: nextStep(status, reason),
    at: new Date().toISOString(),
  };

  // After a time-out, or when the agent left something running, the turn is
  // not over until all of it has exited: until then it may still change the
  // worktree. The result is kept meanwhile. If exit cannot be confirmed the
  // session stays working, and the next check (acp sessions, acp follow)
  // records the kept result once the worker and everything it started are gone.
  const notStarted = result.refused || result.missing || result.cannotRun ? { notStarted: true as const } : {};
  if (deps.settle) store.holdResult(session.id, n, { exitCode: result.code, status, reason, checkpoint, ...notStarted });
  const gone = await settled(deps, log, agentPid);
  if (!gone) {
    append(log, '\n· the agent did not exit when asked; ACP will check on it again\n');
    return;
  }

  // Asked to stop while the agent was finishing: finishTurn ends the turn as
  // stopped. If the stop already ended it, finishTurn changes nothing.
  const measured = { ...checkpoint, ...(await gitState(session)) };
  const ended = store.finishTurn(session.id, n, { exitCode: result.code, status, reason, checkpoint: measured, ...notStarted });
  if (ended) {
    append(log, ended.asked ? '\n· asked you a question\n' : `\n· ${ended.status}${ended.reason ? `: ${ended.reason}` : ''}\n`);
    emit('status', ended.asked ? 'asked you a question' : ended.reason ?? ended.status, ended.status);
  }


}
