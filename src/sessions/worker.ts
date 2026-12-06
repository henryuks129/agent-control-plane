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
import { newAgentSessionId, readAgentLine, sessionTurnArgs } from './agents.js';
import { nextStep, shorten, type SessionCheckpoint } from './checkpoint.js';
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
 * What the agent is sent. A turn that starts a new agent conversation gets
 * ACP's memory, as a run does. A follow-up gets only the new message: the
 * agent already holds the earlier turns, so sending them again would only
 * spend tokens (ADR-0002).
 */
async function promptFor(session: Session, dataDir: string, request: string, earlier: string[]): Promise<string> {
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
  // A conversation started again after the first one failed to begin still
  // needs to know what was asked before.
  const history = earlier.length ? `# Earlier requests in this session\n${earlier.map((text, i) => `${i + 1}. ${text}`).join('\n')}\n` : '';
  return composePrompt(request, [memory, note, history].filter(Boolean).join('\n'));
}

export async function gitState(session: Session, inspect: (args: string[]) => Promise<string> = async args => (await exec('git', args, { cwd: session.worktree, timeout: GIT_TIMEOUT_MS })).stdout): Promise<{ changed: string[]; commits: number; gitInspection: { changed: boolean; commits: boolean } }> {
  // Independent measurements: one unavailable command must not erase the other.
  const [status, count] = await Promise.allSettled([
    inspect(['status', '--porcelain', '-uall']),
    inspect(['rev-list', '--count', 'HEAD', '^' + session.base]),
  ]);
  const commits = count.status === 'fulfilled' ? Number(count.value.trim()) : NaN;
  return {
    changed: status.status === 'fulfilled' ? status.value.split('\n').filter(Boolean).map(line => line.slice(3)).sort() : [],
    commits: Number.isFinite(commits) ? commits : 0,
    gitInspection: { changed: status.status === 'fulfilled', commits: Number.isFinite(commits) },
  };
}

export interface TurnDeps {
  run: CommandRunner;
  /**
   * Resolves true once the agent and anything it started have exited, false
   * when that cannot be confirmed. Without it the agent's own exit is taken
   * as the end.
   */
  settle?: () => Promise<boolean>;
}

export async function runTurn(where: { dataDir: string }, sessionId: string, deps: TurnDeps): Promise<void> {
  const store = new SessionStore(where.dataDir);
  try {
    const session = store.get(sessionId);
    // Stopped before the worker got going: the agent is not started at all.
    if (!session || session.status !== 'working') return;
    const turns = store.turns(sessionId);
    const turn = turns.at(-1)!;
    if (turn.endedAt) return;
    // A stop asked for before this worker got going: end the turn without
    // starting the agent.
    if (session.stopping === turn.n) { store.stop(sessionId, turn.n); return; }
    const log = outputFile(where.dataDir, sessionId);
    append(log, `${turn.n > 1 ? '\n' : ''}> ${turn.request}\n\n`);

    try {
      await work(store, session, turn.n, turn.request, turns.slice(0, -1).map(earlier => earlier.request), where.dataDir, log, deps);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (store.turnOpen(sessionId, turn.n)) {
        if (deps.settle && !(await deps.settle())) return;
        const state = await gitState(session);
        const checkpoint: SessionCheckpoint = { session: session.id, name: session.name, agent: session.agent, model: session.model, agentSessionId: store.get(sessionId)?.agentSessionId, turn: turn.n, status: 'needs you', goal: turns[0].request, lastRequest: turn.request, worktree: session.worktree, branch: session.branch, ...state, lastMessage: '', next: nextStep('needs you', reason), at: new Date().toISOString() };
        const ended = store.finishTurn(sessionId, turn.n, { exitCode: null, status: 'needs you', reason, checkpoint });
        if (ended) { try { append(log, `\n· ${ended.status}${ended.reason ? `: ${ended.reason}` : ''}\n`); } catch { /* The recorded outcome stands if the log cannot be written. */ } }

      }
    }
  } finally {
    store.close();
  }
}

async function work(store: SessionStore, session: Session, n: number, request: string, earlier: string[], dataDir: string, log: string, deps: TurnDeps) {
  const agent = agentById(session.agent)!;
  // No conversation yet: this turn starts one. Claude Code takes an ID chosen
  // here; it is recorded once the turn shows the conversation exists.
  const firstTurn = !session.agentSessionId;
  const chosenId = firstTurn ? newAgentSessionId(session.agent) : session.agentSessionId;
  const prompt = firstTurn ? await promptFor(session, dataDir, request, earlier) : request;
  const minutes = session.timeoutMinutes ?? defaultTimeoutMinutes(session.mode);

  let reported = session.agentSessionId;
  let lastMessage = '';
  let pending = '';
  const read = (line: string) => {
    const event = readAgentLine(session.agent, line);
    // A turn that was stopped no longer speaks for the session.
    if (event.sessionId && event.sessionId !== reported && store.turnOpen(session.id, n)) {
      reported = event.sessionId;
      store.setAgentSessionId(session.id, event.sessionId);
    }
    if (event.text !== undefined) {
      append(log, `${event.text}\n`);
      if (event.kind === 'message') lastMessage = session.agent === 'claude' ? `${lastMessage}\n${event.text}` : event.text;
    }
  };

  // Building the prompt takes a moment; a stop asked for meanwhile means the
  // agent is not started at all.
  if (store.get(session.id)?.stopping === n) { store.stop(session.id, n); return; }
  if (!store.turnOpen(session.id, n)) return;

  const result = await deps.run(agent.binary, sessionTurnArgs(session.agent, { mode: session.mode, cwd: session.worktree, model: session.model, agentSessionId: chosenId, firstTurn }), {
    cwd: session.worktree,
    timeoutMs: minutes * 60_000,
    input: prompt,
    // Pieces of output do not end on line breaks, so the last part of each
    // piece waits for the rest of its line.
    onStdout: chunk => {
      const lines = (pending + chunk).split('\n');
      pending = lines.pop()!;
      lines.forEach(read);
    },
  });
  if (pending) read(pending);

  // After a time-out, or when the agent left something running, the turn is
  // not over until all of it has exited: until then it may still change the
  // worktree. If that cannot be confirmed the session stays working, and
  // the next check (acp sessions, acp follow) sees whether the worker's
  // process group is still alive.
  if (deps.settle && !(await deps.settle())) {
    append(log, '\n· the agent did not exit when asked; ACP will check on it again\n');
    return;
  }

  let status: Exclude<SessionStatus, 'working'> = 'done';
  let reason: string | undefined;
  if (result.refused) {
    status = 'needs you';
    reason = `${agent.name} was not started: ${result.refused}`;
  } else if (result.missing) {
    status = 'needs you';
    reason = `${agent.name} is not installed. To install it, run: ${agent.install}`;
  } else if (result.timedOut) {
    status = 'needs you';
    reason = `${agent.name} ran out of time after ${minutes} minutes. Its work so far is kept in the worktree`;
  } else if (result.code !== 0) {
    status = 'needs you';
    reason = SIGN_IN_REFUSED.test(`${result.stdout}\n${result.stderr}`)
      ? `${agent.name}'s sign-in was refused. Sign in again with: acp connect ${agent.id} --again`
      : `${agent.name} exited with code ${result.code}`;
  }
  // Claude Code's conversation exists once a turn has gone through.
  if (session.agent === 'claude' && firstTurn && status === 'done' && chosenId && store.turnOpen(session.id, n)) store.setAgentSessionId(session.id, chosenId);
  const agentSessionId = session.agent === 'claude' ? (status === 'done' ? chosenId : session.agentSessionId) : reported;

  // Asked to stop while the agent was finishing: finishTurn ends the turn as
  // stopped. If the stop already ended it, finishTurn changes nothing.
  const { changed, commits, gitInspection } = await gitState(session);

  const goal = earlier[0] ?? request;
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
    changed,
    commits,
    gitInspection,
    lastMessage: shorten(lastMessage),
    next: nextStep(status, reason),
    at: new Date().toISOString(),
  };
  const ended = store.finishTurn(session.id, n, { exitCode: result.code, status, reason, checkpoint });
  if (ended) append(log, `\n· ${ended.status}${ended.reason ? `: ${ended.reason}` : ''}\n`);

}
