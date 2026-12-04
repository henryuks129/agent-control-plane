// The web app's API: `/api/app/*`, typed by `./contracts.ts`.
//
// Each route adapts an existing module instead of adding a second copy of
// its logic: sessions are threads, `listAgents` and the usage ledger give
// readiness and plan room, the memory store and resolver give the layers,
// and the skills menu gives `/`. Writes follow the server's rule
// (src/cli/guard.ts): JSON only, and only from acp's own pages.
//
//   GET  /overview                     project, branch, version
//   GET  /agents[?refresh=1]           readiness, models and usage per agent
//   POST /agents/:id/connect           the terminal command that signs it in
//   POST /usage/refresh                ask the agents for new plan readings
//   GET  /threads                      this project's threads
//   POST /threads                      start one: NewThreadRequest
//   GET  /threads/:id                  one thread with its turns and checkpoint
//   GET  /threads/:id/events           server-sent events: RunEvent, then thread changes
//   POST /threads/:id/messages         a follow-up: {text}
//   POST /threads/:id/stop             stop the agent
//   GET  /threads/:id/changes          what the thread changed, from Git
//   GET  /threads/:id/diff?revision=…  the whole diff of that revision, when the page's copy was cut
//   GET  /threads/:id/review           changes, evidence, decision
//   POST /threads/:id/decision         approve or reject one reviewed revision
//   GET  /memory                       the layers and their files
//   GET  /memory/resolve?file=…        what a task on that file would receive
//   GET  /slash                        the `/` menu

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import type http from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';
import { findSecrets } from '../memory/agents-file.js';
import { listProposals } from '../memory/local.js';
import { resolveMemory } from '../memory/resolve.js';
import { loadProjectMemory, loadUserMemory } from '../memory/store.js';
import { listAgents, type AgentStatus } from '../providers/detect.js';
import { AGENTS, agentById } from '../providers/registry.js';
import { writeRefusal } from '../cli/guard.js';
import { statusFor } from '../sessions/api.js';
import { listSessions, projectOf, SESSION_AGENTS, sendFollowUp, showSession, startSession, stopSession, type SessionDeps, type Where } from '../sessions/service.js';
import type { Session, SessionStatus, Turn } from '../sessions/store.js';
import { readEvents, type SessionEvent } from '../sessions/worker.js';
import { slashEntries } from '../skills/menu.js';
import { rpcSession } from '../usage/probes.js';
import { refreshUsage, usageReport, type AgentUsage } from '../usage/service.js';
import { addedLines, alreadyApplied, applyToProject, checkApplies, projectEditsIn, readChanges, touchedPaths, type FullChange } from './changes.js';
import {
  API_PREFIX, type AgentInfo, type FullDiff, type AgentsResponse, type ConnectResponse, type DecideRequest, type Evidence, type MemoryLayer, type MemoryResponse,
  type Overview, type ResolvedMemory, type Review, type ReviewDecision, type RunEvent, type SlashEntry, type StreamMessage, type ThreadDetail,
  type ThreadStatus, type ThreadSummary,
} from './contracts.js';
import { withDecisions } from './decisions.js';

const exec = promisify(execFile);

export interface AppWhere extends Where {
  version: string;
}

class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

function json(response: http.ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  response.end(JSON.stringify(body));
}

async function readBody(request: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) return {};
  const value = JSON.parse(text);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, 'Expected a JSON object');
  return value;
}

const optionalString = (value: unknown, field: string) => {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new HttpError(400, `${field} must be a string`);
  return value;
};

// ---- Adapters from core types to the wire contract ----

const threadStatus = (status: SessionStatus): ThreadStatus => (status === 'needs you' ? 'needs-you' : status);

function toSummary(session: Session, decision: ReviewDecision | null = null): ThreadSummary {
  return {
    id: session.id,
    name: session.name,
    agent: session.agent,
    agentName: agentById(session.agent)?.name ?? session.agent,
    model: session.model ?? null,
    mode: session.mode,
    status: threadStatus(session.status),
    reason: session.reason ?? null,
    turns: session.turns,
    changedFiles: session.checkpoint?.changed.length ?? 0,
    decided: decision?.verdict ?? null,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
  };
}

const toTurn = (turn: Turn) => ({ n: turn.n, request: turn.request, startedAt: turn.startedAt, endedAt: turn.endedAt ?? null, outcome: turn.outcome ? threadStatus(turn.outcome) : null });

function toEvent(event: SessionEvent): RunEvent {
  return { seq: event.seq, turn: event.turn, kind: event.kind, text: event.text, at: event.at, ...(event.status ? { status: threadStatus(event.status) } : {}) };
}

function toAgent(status: AgentStatus, usage: AgentUsage | undefined): AgentInfo {
  const definition = agentById(status.id)!;
  const readiness = !status.installed ? 'not-installed' : status.signedIn === null ? 'unchecked' : status.ready ? 'ready' : 'signed-out';
  return {
    id: status.id,
    name: status.name,
    readiness,
    installed: status.installed,
    version: status.version ?? null,
    signedIn: status.signedIn,
    detail: status.detail,
    models: status.models ?? null,
    canStartThreads: status.ready && SESSION_AGENTS.includes(status.id),
    next: status.next ?? null,
    install: definition.install,
    connectCommand: `acp connect ${status.id}`,
    usage: {
      remainingPercent: usage?.capacity.remainingPercent ?? null,
      windows: (usage?.readings ?? []).map(reading => ({
        window: reading.window,
        usedPercent: reading.used,
        resetsAt: reading.resetsAt ?? null,
        from: reading.from,
        checkedAt: reading.checkedAt,
        plan: reading.plan ?? null,
      })),
    },
  };
}

function textInfo(file: string): { bytes: number | null; lines: number } {
  try {
    const text = fs.readFileSync(file, 'utf8');
    return { bytes: Buffer.byteLength(text), lines: text.trim() ? text.trim().split('\n').length : 0 };
  } catch {
    return { bytes: null, lines: 0 };
  }
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

// ---- The handler ----

/** How long a check of every agent stays fresh. Each check starts every tool on the computer. */
const AGENTS_FRESH_MS = 60_000;

/**
 * `trusted` holds the public origins acp is served from behind a proxy
 * (src/cli/guard.ts); the Host check itself runs in the server before this.
 */
export function createAppApi(where: AppWhere, deps: SessionDeps, trusted: Set<string> = new Set()) {
  let agentsCache: { at: number; statuses: Promise<AgentStatus[]> } | undefined;
  // Approvals write into the person's project, one at a time.
  let approvals: Promise<unknown> = Promise.resolve();

  const statuses = (refresh: boolean) => {
    if (refresh || !agentsCache || Date.now() - agentsCache.at > AGENTS_FRESH_MS) {
      const statuses = listAgents(deps.run);
      agentsCache = { at: Date.now(), statuses };
      statuses.catch(() => { agentsCache = undefined; });
    }
    return agentsCache.statuses;
  };

  async function agents(refresh: boolean): Promise<AgentsResponse> {
    const [list, report] = [await statuses(refresh), usageReport({ dataDir: where.dataDir })];
    const usage = new Map(report.agents.map(agent => [agent.id, agent]));
    return { checkedAt: new Date(agentsCache?.at ?? Date.now()).toISOString(), agents: list.map(status => toAgent(status, usage.get(status.id))) };
  }

  async function overview(): Promise<Overview> {
    let root: string | null = null;
    let branch: string | null = null;
    let problem: string | undefined;
    try {
      root = await projectOf(where.root);
      const head = (await exec('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: root })).stdout.trim();
      branch = head === 'HEAD' ? null : head;
    } catch (error) {
      problem = error instanceof Error ? error.message : String(error);
    }
    const others = new Map<string, number>();
    if (root) {
      for (const session of await listSessions(where, deps, { all: true })) if (session.project !== root) others.set(session.project, (others.get(session.project) ?? 0) + 1);
    }
    return {
      version: where.version,
      project: { root, name: path.basename(root ?? where.root), branch, ...(problem ? { problem } : {}) },
      otherProjects: [...others].map(([project, threads]) => ({ root: project, name: path.basename(project), threads })),
    };
  }

  async function detail(ref: string): Promise<ThreadDetail> {
    const { session, turns } = await showSession(where, ref, deps);
    const checkpoint = session.checkpoint;
    const decision = withDecisions(where.dataDir, store => store.get(session.id));
    return {
      ...toSummary(session, decision),
      branch: session.branch,
      worktree: session.worktree,
      base: session.base,
      turnsList: turns.map(toTurn),
      checkpoint: checkpoint ? {
        turn: checkpoint.turn, status: threadStatus(checkpoint.status), goal: checkpoint.goal, lastRequest: checkpoint.lastRequest, branch: checkpoint.branch,
        worktree: checkpoint.worktree, changed: checkpoint.changed, commits: checkpoint.commits, lastMessage: checkpoint.lastMessage, next: checkpoint.next, at: checkpoint.at,
      } : null,
      decision,
    };
  }

  /**
   * Settles an approval left half done by a process that stopped between
   * writing the files and recording the decision (see decisions.ts).
   * Returns why approval must wait, when the project cannot tell.
   */
  async function settleInterrupted(sessionId: string, project: string, full: FullChange): Promise<string | null> {
    const pending = withDecisions(where.dataDir, store => store.pending(sessionId));
    if (!pending) return null;
    if (pending.revision === full.changes.revision && full.patch.length) {
      if (await alreadyApplied(project, full.patch)) { withDecisions(where.dataDir, store => store.finish(sessionId)); return null; }
      if (!(await checkApplies(project, full.patch))) { withDecisions(where.dataDir, store => store.drop(sessionId)); return null; }
    }
    return 'An earlier approval stopped part way and your project no longer matches either side of it. Check the files it lists, then reject or approve again from a clean state';
  }

  async function review(ref: string): Promise<Review & { patch: Buffer; fullDiff: string }> {
    const { session } = await showSession(where, ref, deps);
    const full = await readChanges(session.worktree, session.base, session.branch);
    const { changes, patch, gitlinks } = full;
    const interrupted = await settleInterrupted(session.id, session.project, full);
    const decision = withDecisions(where.dataDir, store => store.get(session.id));
    const overlap = await projectEditsIn(session.project, touchedPaths(changes.files));
    const secrets = patch.length ? findSecrets(addedLines(patch.toString('utf8'))) : [];
    const applies = patch.length && !decision ? await checkApplies(session.project, patch) : null;

    const checks: Evidence['checks'] = [];
    checks.push(session.status === 'done' ? { name: 'Agent finished', state: 'passed', detail: `Turn ${session.turns} ended normally` }
      : session.status === 'working' ? { name: 'Agent finished', state: 'unknown', detail: 'Still working' }
      : { name: 'Agent finished', state: 'failed', detail: session.status === 'stopped' ? 'Stopped by you' : session.reason ?? 'The last turn did not finish' });
    checks.push(changes.files.length
      ? { name: 'Changes', state: 'passed', detail: `${plural(changes.files.length, 'file')} · +${changes.added} −${changes.removed}` }
      : { name: 'Changes', state: changes.available ? 'failed' : 'unknown', detail: changes.available ? 'Nothing changed in the worktree' : 'The worktree is gone' });
    if (patch.length) {
      checks.push(secrets.length ? { name: 'Secret scan', state: 'failed', detail: `Found in added lines: ${secrets.join(', ')}` } : { name: 'Secret scan', state: 'passed', detail: 'No secrets in added lines' });
      if (gitlinks.length) checks.push({ name: 'Submodules', state: 'failed', detail: `Moves the submodule pointer of ${gitlinks.join(', ')}` });
      if (!decision) {
        checks.push(overlap.length ? { name: 'Applies to your project', state: 'failed', detail: `You have your own edits in ${overlap.join(', ')}` }
          : applies ? { name: 'Applies to your project', state: 'failed', detail: applies } : { name: 'Applies to your project', state: 'passed', detail: 'Applies cleanly' });
      }
    }
    checks.push({ name: 'Tests', state: 'not-run', detail: "acp has not run this project's tests for this thread" });

    const blockedBy = decision ? `Already ${decision.verdict}`
      : interrupted
      ?? (session.status === 'working' ? 'The agent is still working'
      : !changes.available ? 'The worktree is gone, so there is nothing to apply'
      : !changes.files.length ? 'There are no changes to apply'
      : secrets.length ? 'The secret scan failed'
      : gitlinks.length ? `It moves a submodule pointer (${gitlinks.join(', ')}), which writing files cannot apply. Update the submodule yourself`
      : overlap.length ? `You have your own edits in ${overlap.join(', ')}. Commit or put them aside first`
      : applies ? `It does not apply to your project: ${applies}`
      : null);
    return { thread: toSummary(session, decision), changes, evidence: { checks, agentSays: session.checkpoint?.lastMessage || null, blockedBy }, decision, patch, fullDiff: full.fullDiff };
  }

  const publicReview = ({ patch: _patch, fullDiff: _fullDiff, ...rest }: Awaited<ReturnType<typeof review>>): Review => rest;

  async function decide(ref: string, input: Record<string, unknown>): Promise<Review> {
    const verdict = input.verdict;
    if (verdict !== 'approved' && verdict !== 'rejected') throw new HttpError(400, 'verdict must be "approved" or "rejected"');
    const revision = optionalString(input.revision, 'revision');
    if (!revision) throw new HttpError(400, 'Name the revision you reviewed');
    const note = optionalString(input.note, 'note') ?? null;
    const run = async () => {
      const current = await review(ref);
      const id = current.thread.id;
      if (current.decision) throw new HttpError(409, `This change was already ${current.decision.verdict}`);
      if (withDecisions(where.dataDir, store => store.pending(id))) throw new HttpError(409, current.evidence.blockedBy ?? 'An earlier approval is still being settled');
      if (current.changes.revision !== revision) throw new HttpError(409, 'The changes moved on since you reviewed them. Review the new revision');
      let decision: ReviewDecision;
      if (verdict === 'approved') {
        if (current.evidence.blockedBy) throw new HttpError(409, current.evidence.blockedBy);
        const applied = current.changes.files.map(file => file.path);
        // Recorded before the files are written, so a stop in between is found and settled later.
        withDecisions(where.dataDir, store => store.begin(id, revision, note, applied));
        try {
          await applyToProject((await showSession(where, ref, deps)).session.project, current.patch);
        } catch (error) {
          withDecisions(where.dataDir, store => store.drop(id));
          throw new HttpError(409, `It could not be written to your project: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`);
        }
        decision = withDecisions(where.dataDir, store => store.finish(id));
      } else {
        decision = { verdict, revision, note, applied: [], at: new Date().toISOString() };
        withDecisions(where.dataDir, store => store.save(id, decision));
      }
      const rest = publicReview(current);
      return { ...rest, thread: { ...rest.thread, decided: verdict }, decision, evidence: { ...rest.evidence, blockedBy: `Already ${verdict}` } } satisfies Review;
    };
    const next = approvals.then(run, run);
    approvals = next.catch(() => {});
    return next;
  }

  /** The repository's top, where `.acp/` lives, even when acp ui was started in a subfolder. */
  async function projectRoot(): Promise<string> {
    try { return await projectOf(where.root); } catch { return where.root; }
  }

  async function memory(): Promise<MemoryResponse> {
    const root = await projectRoot();
    const project = loadProjectMemory(root);
    const userFile = path.join(where.dataDir, 'memory', 'user.md');
    const user = textInfo(userFile);
    const knowledge = textInfo(path.join(root, '.acp', 'knowledge.md'));
    let local = 0;
    try { local = fs.readdirSync(path.join(root, '.acp', 'local')).length; } catch { /* none yet */ }
    const layers: MemoryLayer[] = [
      { layer: 'user', title: 'You', where: userFile, inGit: false, bytes: user.bytes, summary: user.bytes === null ? 'Not set up' : plural(user.lines, 'line') },
      { layer: 'project', title: 'Project', where: '.acp/knowledge.md', inGit: true, bytes: knowledge.bytes, summary: knowledge.bytes === null ? 'Not set up' : plural(knowledge.lines, 'line') },
      { layer: 'rule', title: 'Folder rules', where: '.acp/rules/', inGit: true, bytes: null, summary: plural(project.rules.length, 'rule') },
      { layer: 'task', title: 'Task', where: '.acp/local/ and thread checkpoints', inGit: false, bytes: null, summary: plural(local, 'local file') },
    ];
    return {
      layers,
      knowledge: project.knowledge,
      rules: project.rules.map(rule => ({ name: rule.name, paths: rule.paths, keywords: rule.keywords, check: rule.check ?? null, learnedFrom: rule.learnedFrom ?? null, body: rule.body })),
      proposals: listProposals(root),
      // The text of the personal layer stays out: it holds notes about every
      // project, and this page only needs to show that it exists.
    };
  }

  async function resolved(file: string): Promise<ResolvedMemory> {
    const bundle = resolveMemory({ project: loadProjectMemory(await projectRoot()), user: loadUserMemory(where.dataDir), files: [file] });
    return { file, sections: bundle.sections.map(section => ({ layer: section.layer, title: section.title, bytes: Buffer.byteLength(section.content) })), omittedRules: bundle.omittedRules };
  }

  function stream(request: http.IncomingMessage, response: http.ServerResponse, ref: string, after: number, first: ThreadSummary) {
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    const send = (message: StreamMessage, id?: number) => response.write(`${id !== undefined ? `id: ${id}\n` : ''}data: ${JSON.stringify(message)}\n\n`);
    let seq = after;
    let last = '';
    let closed = false;
    const tick = async () => {
      if (closed) return;
      for (const event of readEvents(where.dataDir, first.id, seq)) {
        send({ type: 'event', event: toEvent(event) }, event.seq);
        seq = event.seq;
      }
      try {
        const session = (await showSession(where, ref, deps)).session;
        const thread = toSummary(session, withDecisions(where.dataDir, store => store.get(session.id)));
        const key = `${thread.status}|${thread.updatedAt}|${thread.turns}|${thread.decided}`;
        if (key !== last && !closed) { last = key; send({ type: 'thread', thread }); }
      } catch { /* read again next time */ }
    };
    let busy = false;
    const timer = setInterval(() => {
      if (busy) return;
      busy = true;
      tick().finally(() => { busy = false; });
    }, 400);
    // Proxies close a quiet connection; a comment line keeps it open.
    const keepAlive = setInterval(() => { if (!closed) response.write(': keep-alive\n\n'); }, 15_000);
    request.on('close', () => { closed = true; clearInterval(timer); clearInterval(keepAlive); });
    void tick();
  }

  return async (request: http.IncomingMessage, response: http.ServerResponse, url: URL): Promise<boolean> => {
    if (!url.pathname.startsWith(`${API_PREFIX}/`)) return false;
    const parts = url.pathname.slice(API_PREFIX.length + 1).split('/').filter(Boolean).map(decodeURIComponent);
    const [area, ref, action] = parts;
    try {
      if (request.method === 'GET') {
        if (area === 'overview' && !ref) return json(response, 200, await overview()), true;
        if (area === 'agents' && !ref) return json(response, 200, await agents(url.searchParams.get('refresh') === '1')), true;
        if (area === 'memory' && !ref) return json(response, 200, await memory()), true;
        if (area === 'memory' && ref === 'resolve') return json(response, 200, await resolved(url.searchParams.get('file') ?? '')), true;
        if (area === 'slash' && !ref) return json(response, 200, { entries: slashEntries(where.root).map((entry): SlashEntry => ({ ...entry, source: entry.source ?? null })) }), true;
        if (area === 'threads' && !ref) {
          const sessions = (await listSessions(where, deps)).reverse();
          const threads = withDecisions(where.dataDir, store => sessions.map(session => toSummary(session, store.get(session.id))));
          return json(response, 200, { threads }), true;
        }
        if (area === 'threads' && ref && !action) return json(response, 200, await detail(ref)), true;
        if (area === 'threads' && ref && action === 'events') {
          const thread = toSummary((await showSession(where, ref, deps)).session);
          const after = Number(request.headers['last-event-id'] ?? url.searchParams.get('after') ?? 0);
          stream(request, response, ref, Number.isInteger(after) && after > 0 ? after : 0, thread);
          return true;
        }
        if (area === 'threads' && ref && action === 'changes') {
          const { session } = await showSession(where, ref, deps);
          return json(response, 200, (await readChanges(session.worktree, session.base, session.branch)).changes), true;
        }
        if (area === 'threads' && ref && action === 'review') {
          return json(response, 200, publicReview(await review(ref))), true;
        }
        if (area === 'threads' && ref && action === 'diff') {
          const { session } = await showSession(where, ref, deps);
          const full = await readChanges(session.worktree, session.base, session.branch);
          if (!full.changes.revision || full.changes.revision !== url.searchParams.get('revision')) throw new HttpError(409, 'The changes moved on since this revision. Review the new one');
          return json(response, 200, { revision: full.changes.revision, diff: full.fullDiff } satisfies FullDiff), true;
        }
        return false;
      }

      if (request.method === 'POST') {
        const refusal = writeRefusal(request, trusted);
        if (refusal) return json(response, refusal[0], { error: refusal[1] }), true;
        const input = await readBody(request);
        if (area === 'agents' && ref && action === 'connect') {
          const agent = agentById(ref);
          if (!agent) throw new HttpError(404, `Unknown agent "${ref}". Use one of: ${AGENTS.map(candidate => candidate.id).join(', ')}`);
          return json(response, 200, { command: `acp connect ${agent.id}`, steps: agent.signInSteps ?? null } satisfies ConnectResponse), true;
        }
        if (area === 'usage' && ref === 'refresh') {
          await refreshUsage({ dataDir: where.dataDir }, { rpc: rpcSession, now: () => new Date() });
          return json(response, 200, await agents(false)), true;
        }
        if (area === 'threads' && !ref) {
          const mode = input.mode ?? 'ask';
          if (mode !== 'ask' && mode !== 'edit') throw new HttpError(400, 'mode must be "ask" or "edit"');
          const session = await startSession(where, {
            agent: optionalString(input.agent, 'agent') ?? '',
            request: optionalString(input.request, 'request') ?? '',
            name: optionalString(input.name, 'name'),
            model: optionalString(input.model, 'model'),
            mode,
          }, deps);
          return json(response, 201, toSummary(session)), true;
        }
        if (area === 'threads' && ref && action === 'messages') {
          // A decided thread is closed: more work there could never be approved.
          const { session } = await showSession(where, ref, deps);
          const closed = withDecisions(where.dataDir, store => store.get(session.id) ?? store.pending(session.id));
          if (closed) throw new HttpError(409, `This thread's change was ${closed.verdict}, so the thread is closed. Start a new thread to carry on`);
          return json(response, 200, toSummary(await sendFollowUp(where, ref, optionalString(input.text, 'text') ?? '', deps))), true;
        }
        if (area === 'threads' && ref && action === 'stop') return json(response, 200, toSummary(await stopSession(where, ref, deps))), true;
        if (area === 'threads' && ref && action === 'decision') return json(response, 200, await decide(ref, input)), true;
        return false;
      }
      return false;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      json(response, error instanceof HttpError ? error.status : statusFor(message), { error: message });
      return true;
    }
  };
}
