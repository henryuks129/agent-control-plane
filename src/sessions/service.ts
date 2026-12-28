// What can be done with sessions. The commands and the server API both call
// these, so a session behaves the same however it is reached.

import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import { promisify } from 'node:util';
import { attachSkills, CHOSEN_SCOPE } from '../design/skills.js';
import { GitManager } from '../git/worktrees.js';
import { agentStatus, type CommandRunner } from '../providers/detect.js';
import { AGENTS, agentById, checkModelName, signInCommand, type AgentId, type RunMode } from '../providers/registry.js';

export const SESSION_AGENTS: AgentId[] = ['claude', 'codex', 'opencode'];
import { forgetTurnContext } from '../app/context.js';
import { isApplying, withDecisions } from '../app/decisions.js';
import type { AskTool } from './ask.js';
import { NotNow, type QueuedRef } from './queue-store.js';
import { SessionStore, type Session, type Turn } from './store.js';
import { outputFile } from './worker.js';

const exec = promisify(execFile);

export interface SessionDeps {
  run: CommandRunner;
  /** Starts the background worker for the session's current turn, opened as `launch`, and returns its process ID. */
  startWorker(sessionId: string, turn?: number, launch?: string): number | undefined;
  /** Ends a worker and the agent it started; `force` when asking politely did not work. */
  stopProcess(pid: number, force?: boolean): void;
  /** True while the worker or anything it started is still running. */
  isAlive(pid: number): boolean;
  /** True while the single process `pid` (not its group) is running. Defaults to asking the system. */
  isRunning?(pid: number): boolean;
  /** Used by the worker: true once its agent (`agent`, when known) and whatever that started have exited. */
  settle?: (agent?: number) => Promise<boolean>;
  /** Used by the worker: how to start the tool its agent asks the person with. */
  askTool?: (sessionId: string, turn: number, launch: string) => AskTool;
  /** How often to check on a worker, in ms. */
  pollMs?: number;
  /** How long a worker gets to end after each request to stop, in ms. */
  stopGraceMs?: number;
  /**
   * When what runs acp last started, in ms since 1970: work queued before that
   * waits for Resume. Defaults to when this computer started; the server
   * gives its own start.
   */
  restartedAt?(): number;
}

/** What tells whether recorded work is still going on. */
export type Checks = Pick<SessionDeps, 'isAlive' | 'isRunning' | 'restartedAt'>;

export interface Where {
  /** The project's folder. */
  root: string;
  worktreeDir: string;
  dataDir: string;
  /** How many sessions may work at once. Defaults to `sessionLimit()`. */
  limit?: number;
  /** How long to wait for another process's write lock, in ms. The server passes SERVER_BUSY_MS. */
  busyMs?: number;
}

/**
 * The server answers every request on one thread, so it waits only briefly
 * for a write lock held elsewhere and answers with an error instead.
 */
export const SERVER_BUSY_MS = 250;

export interface NewSessionInput {
  agent: string;
  request: string;
  name?: string;
  mode: RunMode;
  model?: string;
  files?: string[];
  timeoutMinutes?: number;
  /** The agent writes a plan and may edit only after the person's go-ahead, whatever `mode` says. */
  planFirst?: boolean;
  /** Runs once the worktree exists and before the agent starts, to put files there. Its failure cancels the start. */
  prepare?: (worktree: string, sessionId: string) => Promise<void>;
}

export interface FollowUpOptions {
  /** Moves the thread to this agent; it starts a conversation of its own, given the earlier requests. */
  agent?: string;
  /** The model for this turn and the ones after it. With the same agent the conversation carries on. */
  model?: string;
  /**
   * Runs once the turn is admitted and before the agent starts. Its failure
   * takes the turn back. It sets the skills chosen for the turn; without it,
   * the turn chose none.
   */
  prepare?: (session: Session, stopped: () => boolean) => Promise<void>;
  /** The waiting message this turn is for. If the turn cannot start, the message goes back to the queue. */
  queued?: QueuedRef;
  /** The open question this turn answers. If the turn cannot start, the question is open again. */
  answering?: string;
  /** This turn writes a plan, and the thread may edit only after the person's go-ahead. */
  planFirst?: boolean;
  /** The person's go-ahead for the plan this turn, by number, wrote. */
  goAhead?: number;
  /** True once whatever sent this has stopped (a server shutting down): no turn is admitted, and one admitted is taken back before its worker starts. */
  halted?: () => boolean;
}

export const DEFAULT_SESSION_LIMIT = 3;

/**
 * How many sessions may work at the same time on this computer. Three by
 * default: every session spends the same plan and rate limit, each agent
 * holds several hundred MB of memory, and each ends in a branch the person
 * must review (ADR-0009 §5).
 */
export function sessionLimit(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env.ACP_SESSION_LIMIT);
  return Number.isInteger(value) && value > 0 ? value : DEFAULT_SESSION_LIMIT;
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9-]{0,39}$/;

/**
 * Once a turn is recorded, the steps that hand it to its worker wait the
 * full time for the lock, as a worker does. A short wait there could leave
 * a recorded turn with no worker, which no request could then take back.
 */
const handoff = (where: Pick<Where, 'dataDir'>) => ({ dataDir: where.dataDir });

/**
 * After a handoff failed or was turned away: releases the turn this process
 * opened, unless a worker has recorded itself for it meanwhile (that worker
 * then owns it). A turn a stop was asked for ends as stopped.
 *
 * If the lock outlasts the wait, the release is tried again later, waiting
 * longer each time (up to 30 s): a check releases a turn only once its
 * launcher has gone, so in a server that keeps running nothing else would.
 * The timer does not keep a command running; once it exits, the next check
 * releases the turn. Every attempt waits for the lock only as long as the
 * caller's own wait: in the server, where the retries share the thread that
 * answers every request, that is the short SERVER_BUSY_MS. `retryMs` is
 * shortened in tests.
 */
export function releaseOwnLaunch(where: Pick<Where, 'dataDir' | 'busyMs'>, id: string, turn: number, options: { retryMs?: number } = {}) {
  const attempt = (delay: number) => {
    try {
      withStore(where, store => store.releaseLaunch(id, turn, process.pid));
    } catch {
      setTimeout(() => attempt(Math.min(delay * 2, 30_000)), delay).unref();
    }
  };
  attempt(options.retryMs ?? 1000);
}

export function withStore<T>(where: Pick<Where, 'dataDir' | 'busyMs'>, work: (store: SessionStore) => T): T {
  const store = new SessionStore(where.dataDir, { busyMs: where.busyMs });
  try {
    return work(store);
  } finally {
    store.close();
  }
}

/**
 * The project a folder belongs to: the top of its Git repository, so a
 * session started from a subfolder is still found from the project's root.
 */
export async function projectOf(root: string): Promise<string> {
  try {
    // The system's own spelling of the path, so the same folder always compares equal (on Windows Git answers with forward slashes).
    return fs.realpathSync.native((await exec('git', ['rev-parse', '--show-toplevel'], { cwd: root })).stdout.trim());
  } catch {
    throw new Error('This folder is not a Git repository, so sessions cannot have their own worktrees. Run this from your project folder.');
  }
}

/**
 * A session still marked working whose worker is gone will never finish: say
 * so. An unrecorded worker stays occupied: elapsed time cannot establish
 * that a detached process never started.
 *
 * Also where a restart pauses the queues: every command, request and worker
 * comes through here before it looks at a queue or opens a turn, so none of
 * them can start what waited through the restart.
 */
export function reconcile(store: SessionStore, deps: Checks) {
  const running = deps.isRunning ?? processRunning;
  for (const session of store.working()) {
    // Nothing recorded a worker, and the process that was to start one is
    // gone. A worker it started meanwhile records itself before it starts the
    // agent; the release only applies while none has.
    if (session.pid === undefined && session.launcher !== undefined && !running(session.launcher)) {
      store.releaseLaunch(session.id, session.turns, session.launcher);
      continue;
    }
    if (session.pid !== undefined && !deps.isAlive(session.pid)) {
      // The worker had the turn's result and was confirming the agent had
      // exited. Everything it started has now gone: the result stands.
      const pending = store.pendingResult(session.id, session.turns);
      if (pending) store.finishTurn(session.id, session.turns, pending, session.pid);
      // A stop is waiting on this worker: it ended because it was asked to.
      else if (session.stopping === session.turns) store.stop(session.id, session.turns, session.pid);
      else store.needsYou(session.id, "ACP's background worker stopped before the agent finished. Send a follow-up to try again", session.turns, session.pid);
    }
  }
  store.settleQueues((deps.restartedAt ?? computerStart)());
}

/** When this computer started, in ms since 1970. */
export const computerStart = () => Date.now() - os.uptime() * 1000;

/** Whether one process is running. EPERM: it is, as another account's. */
function processRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** A short name from the request's first words, so sessions are told apart at a glance. */
function nameFrom(request: string, agent: string, taken: (name: string) => boolean): string {
  const base = request.toLowerCase().replace(/[^a-z0-9\s-]/g, ' ').split(/\s+/).filter(Boolean).slice(0, 4).join('-').slice(0, 36).replace(/-+$/, '') || agent;
  if (!taken(base)) return base;
  for (let n = 2; ; n++) if (!taken(`${base}-${n}`)) return `${base}-${n}`;
}

export function find(store: SessionStore, project: string, ref: string): Session {
  const session = store.find(project, ref);
  if (!session) {
    const names = store.list(project).map(candidate => candidate.name);
    throw new Error(`No session called "${ref}" in this project. Sessions: ${names.join(', ') || 'none'}`);
  }
  return session;
}

function launch(store: SessionStore, session: Session, deps: SessionDeps): Session {
  // A worker that fails to start must not leave the session marked working
  // with nothing behind it; the worktree is kept for a follow-up.
  let pid: number | undefined;
  let why = '';
  try {
    pid = deps.startWorker(session.id, session.turns, session.launch);
  } catch (error) {
    why = `: ${error instanceof Error ? error.message : String(error)}`;
  }
  if (pid === undefined) store.needsYou(session.id, `ACP could not start its background worker${why}`, session.turns);
  // Only as this turn's worker; one that lost its turn meanwhile is ended,
  // and the turn, if still this launcher's, released (as stopped, when a
  // stop is why it was lost).
  else if (!store.setPid(session.id, pid, session.turns)) {
    deps.stopProcess(pid);
    store.releaseLaunch(session.id, session.turns, process.pid);
  }
  return store.get(session.id)!;
}

/** The agent a session may run, by id; refused when it is unknown or cannot hold a conversation. */
export function sessionAgent(id: string) {
  const agent = agentById(id);
  if (!agent) throw new Error(`Unknown agent "${id}". Use one of: ${AGENTS.map(candidate => candidate.id).join(', ')}`);
  // A follow-up has to reach the same conversation, and only these tools'
  // conversation IDs are read so far (see sessionTurnArgs).
  if (!SESSION_AGENTS.includes(agent.id)) throw new Error(`Sessions work with ${SESSION_AGENTS.join(', ')} for now. Use acp run ${agent.id} for a single request.`);
  return agent;
}

export async function checkReady(agent: ReturnType<typeof sessionAgent>, run: CommandRunner) {
  const status = await agentStatus(agent, run);
  if (!status.installed) throw new Error(`${agent.name} is not installed. To install it, run: ${agent.install}`);
  if (status.cannotStart) throw new Error(`${agent.name} cannot be started: ${status.cannotStart}`);
  // Ready, not only signed in: OpenCode's free models need no sign-in.
  if (!status.ready) throw new Error(`${agent.name} is not signed in. Run acp connect ${agent.id} (it opens ${signInCommand(agent)})`);
}

/**
 * A thread whose change was approved or rejected is closed: more work there
 * could never be approved. Checked for every follow-up, however it arrives.
 */
export function checkOpen(dataDir: string, session: Session) {
  if (isApplying(dataDir, session.id)) throw new NotNow('This change is being applied now, so the thread is closed. Start a new thread to carry on');
  const decided = withDecisions(dataDir, decisions => decisions.get(session.id) ?? decisions.pending(session.id));
  if (decided) throw new NotNow(`This thread's change was ${decided.verdict}, so the thread is closed. Start a new thread to carry on`);
}

/** A plan is only worth reading before anything changes if the agent cannot change anything. */
function checkCanPlan(agent: ReturnType<typeof sessionAgent>) {
  if (!agent.readOnly) throw new Error(`${agent.name} has no read-only mode, so it cannot plan first. Pick another agent, or send this without a plan`);
}

export async function startSession(where: Where, input: NewSessionInput, deps: SessionDeps): Promise<Session> {
  const agent = sessionAgent(input.agent);
  if (input.planFirst) checkCanPlan(agent);
  const request = input.request.trim();
  if (!request) throw new Error('A session needs a request.');
  if (input.name !== undefined && !NAME.test(input.name)) throw new Error('A session name uses letters, digits and dashes, up to 40 characters.');
  // Checked here too, so a bad name is refused before a worktree is made.
  if (input.model) checkModelName(input.model);
  const project = await projectOf(where.root);
  const limit = where.limit ?? sessionLimit();

  // The quick refusals come first, so a refused session leaves no worktree.
  withStore(where, store => {
    reconcile(store, deps);
    store.checkRoom(limit);
    if (input.name && store.nameTaken(project, input.name)) throw new Error(`A session called "${input.name}" already exists in this project.`);
  });
  await checkReady(agent, deps.run);

  // Time first, so ids sort by age; the random part keeps two started in the
  // same millisecond apart.
  const id = `s-${Date.now().toString(36)}${randomBytes(2).toString('hex')}`;
  const base = (await exec('git', ['rev-parse', 'HEAD'], { cwd: project })).stdout.trim();
  const worktree = await new GitManager(project, where.worktreeDir).ensureWorktree(`session-${id}`);
  const branch = `acp/session-${id}`;

  let session: Session;
  try {
    await input.prepare?.(worktree, id);
    session = withStore(where, store => {
      const name = input.name ?? nameFrom(request, agent.id, candidate => store.nameTaken(project, candidate));
      return store.create({ id, name, project, agent: agent.id, model: input.model, mode: input.planFirst ? 'ask' : input.mode, plan: input.planFirst ? 'writing' : undefined, files: input.files ?? [], timeoutMinutes: input.timeoutMinutes, worktree, branch, base }, request, limit);
    });
  } catch (error) {
    // Refused before the session was recorded: another session took the
    // last place or the name meanwhile. The worktree made for this one holds
    // nothing yet, so it goes.
    await exec('git', ['worktree', 'remove', '--force', worktree], { cwd: project }).catch(() => {});
    await exec('git', ['branch', '-D', branch], { cwd: project }).catch(() => {});
    throw error;
  }
  // Recorded: from here a worker may take the worktree, so it is kept.
  try {
    return withStore(handoff(where), store => launch(store, session, deps));
  } catch (error) {
    releaseOwnLaunch(where, session.id, session.turns);
    throw error;
  }
}

export async function sendFollowUp(where: Where, ref: string, text: string, deps: SessionDeps, options: FollowUpOptions = {}): Promise<Session> {
  const message = text.trim();
  if (!message) throw new Error('A follow-up needs a message.');
  const project = await projectOf(where.root);
  const switchTo = options.agent ? sessionAgent(options.agent) : undefined;
  if (options.model) checkModelName(options.model);
  // The quick refusals come first, so a refused follow-up changes nothing.
  const current = withStore(where, store => { reconcile(store, deps); return find(store, project, ref); });
  checkOpen(where.dataDir, current);
  const moving = switchTo && switchTo.id !== current.agent ? switchTo : undefined;
  if (options.planFirst || (current.plan && options.goAhead === undefined)) checkCanPlan(moving ?? sessionAgent(current.agent));
  if (moving) await checkReady(moving, deps.run);

  if (options.halted?.()) throw new NotNow('acp is shutting down; the message waits for the next start');
  const { before, opened } = withStore(where, store => {
    reconcile(store, deps);
    const session = find(store, project, ref);
    checkOpen(where.dataDir, session);
    const owner = store.workerPid(session.id);
    if (owner !== undefined && deps.isAlive(owner)) throw new NotNow(`The previous worker for ${session.name} is still working and running; its worktree cannot start another turn yet.`);
    return { before: session, opened: store.openTurn(session.id, message, where.limit ?? sessionLimit(), { agent: moving?.id, model: options.model, planFirst: options.planFirst, goAhead: options.goAhead }, process.pid, options.queued, options.answering) };
  });
  // Every turn sets the skills chosen for it, so one chosen for an earlier
  // turn never stays, whichever way (app, `acp send`, the sessions route) the
  // follow-up came in.
  // Words about a plan and the go-ahead belong to the request its skills were chosen for, so those stay.
  const prepare = options.prepare ?? (async (session: Session) => { if (!before.plan) await attachSkills(session.worktree, [], undefined, { scope: CHOSEN_SCOPE }); });
  try {
    forgetTurnContext(where.dataDir, opened.id, opened.turns);
    // A stop asked for while the turn is prepared (waiting for a lock, say) is
    // checked before anything is written, not only before the worker starts.
    await prepare(opened, () => withStore(where, store => store.get(opened.id)?.stopping === opened.turns));
    // Stopped while it was prepared: taken back below, and a queued message goes back to wait.
    if (options.halted?.()) throw new NotNow('acp shut down before this message started. It is paused: resume the thread to send it');
  } catch (error) {
    // Only while this turn still owns the session; a stop or a later turn is left as it is.
    try {
      withStore(handoff(where), store => { if(store.get(opened.id)?.stopping === opened.turns) store.stop(opened.id,opened.turns); else store.cancelTurn(before, error instanceof Error ? error.message : String(error)); });
    } catch { releaseOwnLaunch(where, opened.id, opened.turns); }
    throw error;
  }
  // The turn may have been stopped, or replaced by a newer one, while it was prepared.
  // Checked once more where the worker is recorded, and a worker that lost that race is ended at once.
  const stopped = () => new Error(`${opened.name}'s turn ${opened.turns} was stopped before it started.`);
  try {
    return withStore(handoff(where), store => {
      if (store.get(opened.id)?.stopping === opened.turns) {store.stop(opened.id,opened.turns);throw stopped();}
      if (!store.claimTurn(opened.id, opened.turns)) throw stopped();
      let pid: number | undefined;
      try { pid = deps.startWorker(opened.id, opened.turns, opened.launch); }
      catch (error) {
        store.needsYou(opened.id, `ACP could not start its background worker: ${error instanceof Error ? error.message : String(error)}`, opened.turns);
        return store.get(opened.id)!;
      }
      if (pid === undefined) { store.needsYou(opened.id, 'ACP could not start its background worker', opened.turns); return store.get(opened.id)!; }
      if (!store.claimTurn(opened.id, opened.turns, pid)) {
        deps.stopProcess(pid);
        throw stopped();
      }
      return store.get(opened.id)!;
    });
  } catch (error) {
    // Turned away or interrupted after the turn was recorded: it must not
    // stay working with no worker. Guarded, so a turn that a worker took or
    // that already ended is left as it is.
    releaseOwnLaunch(where, opened.id, opened.turns);
    throw error;
  }
}

async function gone(pid: number, deps: SessionDeps): Promise<boolean> {
  const grace = deps.stopGraceMs ?? 5000;
  const poll = deps.pollMs ?? 100;
  for (let waited = 0; deps.isAlive(pid); waited += poll) {
    if (waited >= grace) return false;
    await new Promise(resolve => setTimeout(resolve, poll));
  }
  return true;
}

/**
 * Stops the session's worker and its agent. The session is marked stopped
 * only once they are confirmed gone: until then the agent may still be
 * changing the worktree, so no follow-up may start there.
 */
/** The session after a stop, with the turn the stop was for and how that turn ended. */
export type StoppedSession = Session & { stop: { turn: number; outcome?: Turn['outcome'] } };

/** `turn`, when given, is the turn the caller meant: a different running turn is refused, not stopped. */
export async function stopSession(where: Where, ref: string, deps: SessionDeps, options: { turn?: number } = {}): Promise<StoppedSession> {
  const project = await projectOf(where.root);
  const session = withStore(where, store => {
    reconcile(store, deps);
    const { id } = find(store, project, ref);
    // A different turn running now was not seen by the caller: refused before
    // anything changes, the queue included.
    const current = store.get(id)!;
    if (options.turn !== undefined && current.status === 'working' && options.turn !== current.turns) {
      throw new Error(`${current.name} is now working on turn ${current.turns}, not turn ${options.turn}, so nothing was stopped. Look at the thread again and stop it if you still want to.`);
    }
    // The queue is held first: a message about to start is either held here
    // or already the open turn, which is then the one stopped.
    const waiting = store.queue.next(id) !== undefined;
    // With nothing to stop, a queue that is paused already keeps its reason:
    // it can be the only thing that says a message may have run before. So
    // does one whose stop is not confirmed yet: the turn's end records that.
    if (waiting || current.status === 'working') store.queue.pause(id, 'stopped', null, { keep: true });
    // An agent that asked has ended its turn: cancelling the question is the whole stop.
    const cancelled = store.cancelQuestion(id);
    const found = store.get(id)!;
    // Another acp may have started a turn between the two reads: still only the turn named.
    if (options.turn !== undefined && found.status === 'working' && options.turn !== found.turns) {
      throw new Error(`${found.name} is now working on turn ${found.turns}, not turn ${options.turn}, so nothing was stopped. Its queue is held; resume it when you are ready.`);
    }
    if (found.status !== 'working') {
      if (waiting || cancelled) return found;
      throw new Error(`${found.name} is not working (${found.status}), so there is nothing to stop.`);
    }
    // Recorded before the wait: a check that finds the worker gone meanwhile,
    // or the worker finishing on its own, ends this turn as stopped.
    store.requestStop(found.id, found.turns);
    return found;
  });
  // Between two turns: holding the queue, or cancelling the question, was the whole stop.
  if (session.status !== 'working') return { ...session, stop: { turn: session.turns, outcome: 'stopped' } };
  if (session.pid === undefined) {
    // Its worker is being started and not yet recorded, so there is nothing
    // to signal and no way to see it end. The stop is recorded: the worker
    // checks for it before starting the agent, and a stop repeated once the
    // worker is recorded can confirm it. Elapsed time proves nothing about a detached worker.
    throw new Error(`${session.name} is still starting, so its stop is not confirmed yet. Run acp stop ${session.name} again once worker ownership is recorded.`);
  } else {
    deps.stopProcess(session.pid);
    if (!(await gone(session.pid, deps))) {
      deps.stopProcess(session.pid, true);
      if (!(await gone(session.pid, deps))) {
        throw new Error(`ACP could not confirm that ${session.name}'s agent stopped (process ${session.pid}). It is still marked working; try acp stop ${session.name} again.`);
      }
    }
  }
  return withStore(where, store => {
    // Only the turn that was asked to stop: a turn that finished meanwhile
    // keeps its own outcome.
    store.stop(session.id, session.turns);
    const turn = store.turns(session.id).find(candidate => candidate.n === session.turns);
    return { ...store.get(session.id)!, stop: { turn: session.turns, outcome: turn?.outcome } };
  });
}

export async function listSessions(where: Where, deps: Checks, options: { all?: boolean } = {}): Promise<Session[]> {
  const project = options.all ? undefined : await projectOf(where.root);
  return withStore(where, store => {
    reconcile(store, deps);
    return store.list(project);
  });
}

export async function showSession(where: Where, ref: string, deps: Checks): Promise<{ session: Session; turns: Turn[] }> {
  const project = await projectOf(where.root);
  return withStore(where, store => {
    reconcile(store, deps);
    const session = find(store, project, ref);
    return { session, turns: store.turns(session.id) };
  });
}

/** The session's output from byte `from` on, and where to read from next time. */
export function readOutput(dataDir: string, sessionId: string, from: number): { text: string; next: number } {
  const file = outputFile(dataDir, sessionId);
  if (!fs.existsSync(file)) return { text: '', next: from };
  const size = fs.statSync(file).size;
  if (from >= size) return { text: '', next: size };
  const buffer = Buffer.alloc(size - from);
  const handle = fs.openSync(file, 'r');
  try {
    fs.readSync(handle, buffer, 0, buffer.length, from);
  } finally {
    fs.closeSync(handle);
  }
  return { text: buffer.toString('utf8'), next: size };
}

/** How long `acp follow` leaves the next message to the worker, and then waits between looks. */
const START_NEXT_MS = 2000;

/**
 * Prints the session's output and keeps printing as it grows, until the
 * current turn and any queued message that may still start have ended.
 * Returns the session as it ended.
 *
 * `startNext` starts what waits. The worker does that after its turn, but one
 * that was lost never will, and with the app closed nothing else looks: the
 * following would wait for good.
 */
export async function followSession(where: Where, ref: string, write: (text: string) => void, deps: Checks & { pollMs?: number; startNext?: () => Promise<void> }): Promise<Session> {
  const project = await projectOf(where.root);
  const id = withStore(where, store => find(store, project, ref).id);
  let offset = 0;
  const drain = () => {
    const { text, next } = readOutput(where.dataDir, id, offset);
    if (text) write(text);
    offset = next;
  };
  let idleSince: number | undefined;
  let starting: Promise<void> | undefined;
  try {
    for (;;) {
      drain();
      const { session, more } = withStore(where, store => {
        reconcile(store, deps);
        // The queue is read first: a message leaves it only as its turn opens,
        // so one that starts in between shows as a working session.
        const more = store.queue.next(id) !== undefined && !store.closed(id);
        const session = store.get(id)!;
        // What waits behind a question or a plan starts only once the person has replied.
        return { session, more: more && !session.question && session.plan !== 'ready' };
      });
      // What a start of its own still changes belongs in the answer too.
      if (session.status !== 'working' && !more && !starting) {
        // The worker writes its last lines before it marks the turn ended.
        drain();
        return session;
      }
      if (session.status === 'working' || starting) idleSince = undefined;
      else if (Date.now() - (idleSince ??= Date.now()) >= START_NEXT_MS) {
        // Not awaited: it may start other threads too, and checking their
        // agents can take a minute, which must not hold up this one's output.
        // Another process may hold the database; the next look tries again.
        starting = deps.startNext?.().catch(() => {}).finally(() => { starting = undefined; });
      }
      await new Promise(resolve => setTimeout(resolve, deps.pollMs ?? 500));
    }
  } finally {
    // Also when a look fails: the command exits after this, which would cut
    // off a message being started.
    await starting;
  }
}
