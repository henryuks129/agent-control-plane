// The web app's API: `/api/app/*`, typed by `./contracts.ts`.
//
// Each route adapts an existing module instead of adding a second copy of
// its logic: sessions are threads, `listAgents` and the usage ledger give
// readiness and plan room, the memory store and resolver give the layers,
// and the skills menu gives `/`. Writes follow the server's rule
// (src/cli/guard.ts): JSON only, and only from acp's own pages.
//
//   GET  /projects                     the sidebar's projects; POST adds a folder, POST /projects/clone clones one
//   POST /projects/:id/remove          off the list (files stay)
//   GET  /folders?path=                folders on this computer, to pick a project
//   GET  /folders?scope=project&path=  folders inside the project, to pick context
//   POST /attachments                  a file for a message: {name, type, data (base64)}
//   GET  /capabilities                 what + can add: words, skills, MCP servers
//   Project routes below take ?project=<id>; without it, the folder acp ui started in.
//
//   GET  /overview                     project, branch, version
//   GET  /agents[?refresh=1]           readiness, models and usage per agent
//   POST /agents/:id/connect           the terminal command that signs it in
//   POST /usage/refresh                ask the agents for new plan readings
//   GET  /threads                      this project's threads
//   POST /threads                      start one: NewThreadRequest
//   GET  /threads/:id                  one thread with its turns and checkpoint
//   GET  /threads/:id/events           server-sent events: RunEvent, then thread changes
//   POST /threads/:id/messages         a follow-up: FollowUpRequest (may move to another agent or model; `queue` lets it wait)
//   POST /threads/:id/queue/resume     start a paused queue again
//   POST /threads/:id/queue/:message/edit | move | remove   change a message that still waits
//   POST /threads/:id/stop             stop the agent
//   GET  /threads/:id/changes          what the thread changed, from Git
//   GET  /threads/:id/diff?revision=…  the whole diff of that revision, when the page's copy was cut
//   GET  /threads/:id/review           changes, evidence, decision
//   POST /threads/:id/decision         approve or reject one reviewed revision
//   GET  /memory                       the layers and their files
//   GET  /memory/resolve?file=…        what a task on that file would receive
//   GET  /slash                        the `/` menu
//   GET  /chats                        Claude Code and Codex chats found for this project, imported or not
//   GET  /chats?q=…                    search imported chats
//   GET  /chats/:id                    one imported chat with its messages
//   POST /chats/import                 import chats: ImportChatsRequest (secrets removed first)

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import type http from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';
import { findSecrets } from '../memory/agents-file.js';
import { acceptProposal, listProposals } from '../memory/local.js';
import { resolveMemory } from '../memory/resolve.js';
import { initProjectMemory, loadProjectMemory, loadUserMemory } from '../memory/store.js';
import { listAgents, type AgentStatus } from '../providers/detect.js';
import { AGENTS, agentById, signInCommand } from '../providers/registry.js';
import { writeRefusal } from '../cli/guard.js';
import { statusFor } from '../sessions/api.js';
import { editQueued, moveQueued, readQueue, removeQueued, resumeQueue, sendMessage, sendOrQueue } from '../sessions/queue.js';
import { listSessions, projectOf, SERVER_BUSY_MS, SESSION_AGENTS, showSession, startSession, stopSession, type SessionDeps, type Where } from '../sessions/service.js';
import { NotNow } from '../sessions/queue-store.js';
import type { Session, SessionStatus, Turn } from '../sessions/store.js';
import { eventsFile, outputFile, readEvents, type SessionEvent } from '../sessions/worker.js';
import { appError, forApp } from '../sessions/app-text.js';
import { realSystem, type SystemDeps } from './terminal.js';
import { slashEntries } from '../skills/menu.js';
import { rpcSession } from '../usage/probes.js';
import { refreshUsage, usageReport, type AgentUsage } from '../usage/service.js';
import { ContextError, contextBlock, insideReally, placeContext, prepareTurnContext, readTurnContext, resolveContext, saveAttachment, saveTurnContext, toTurnContext } from './context.js';
import { cloneAddressProblem, cloneFolderName, cloneInto, expandHome, listFolders, repositoryRoot, withRegistry } from './projects.js';
import { availableSkills } from '../design/skills.js';
import { loadAllMcp, loadRecord } from '../skills/import.js';
import { addedLines, holdsResult, applyToProject, checkApplies, projectEditsIn, readChanges, stateOf, touchedPaths, type FullChange } from './changes.js';
import {
  API_PREFIX, type AgentInfo, type FullDiff, type AgentsResponse, type ConnectResponse, type DecideRequest, type Evidence, type MemoryLayer, type MemoryResponse,
  type Overview, type ResolvedMemory, type Review, type ReviewDecision, type RunEvent, type SlashEntry, type StreamMessage, type ThreadDetail,
  type SentMessage, type ThreadStatus, type ThreadSummary, type ThreadTurn, type Capabilities, type FolderListing, type ProjectEntry,
  type ChatDetail, type ChatsResponse, type ChatSearchResponse, type ImportChatsRequest, type ImportChatsResponse,
} from './contracts.js';
import { markApplying, settleWriter, withDecisions } from './decisions.js';
import { withProjectLock } from './project-lock.js';
import { findChats, forgetChats, importChats, realChatDeps, searchChats, showChat, type ChatDeps } from '../chats/service.js';

export { markApplying };

const exec = promisify(execFile);

export interface AppWhere extends Where {
  version: string;
}

const MAX_BODY_BYTES = 16 * 1024 * 1024;


/** The end of a thread's whole output, for threads from before live events were recorded. */
const OUTPUT_SHOWN_BYTES = 256 * 1024;
function threadOutput(file: string): { text: string; cut: boolean } {
  let size: number;
  try { size = fs.statSync(file).size; } catch { return { text: '', cut: false }; }
  const start = Math.max(0, size - OUTPUT_SHOWN_BYTES);
  const handle = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(size - start);
    fs.readSync(handle, buffer, 0, buffer.length, start);
    return { text: buffer.toString('utf8'), cut: start > 0 };
  } finally { fs.closeSync(handle); }
}

class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

function json(response: http.ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  response.end(JSON.stringify(body));
}

async function readBody(request: http.IncomingMessage): Promise<Record<string, unknown>> {
  if (Number(request.headers['content-length']) > MAX_BODY_BYTES) { request.resume(); throw new HttpError(413, 'Attachments can be up to 10 MB'); }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({destroyOnReturn: false})) {
    const piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += piece.length;
    // An attachment's limit, base64 encoded, with room for the rest of the body.
    if (size > MAX_BODY_BYTES) { request.resume(); throw new HttpError(413, 'Attachments can be up to 10 MB'); }
    chunks.push(piece);
  }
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

/** Each stream reads new complete event lines; an idle poll only stats the log. */
export function createEventReader(file: string) {
  let offset=0;
  let identity='';
  const read = async (afterSeq: number): Promise<SessionEvent[]> => {
    let handle: Awaited<ReturnType<typeof fs.promises.open>>;
    try { handle=await fs.promises.open(file,'r'); } catch { return []; }
    try {
      const stat=await handle.stat();
      const current=stat.dev+':'+stat.ino;
      if (current!==identity || stat.size<offset) {offset=0;identity=current;}
      if (stat.size<=offset) return [];
      const bytes=Buffer.alloc(stat.size-offset);
      const {bytesRead}=await handle.read(bytes,0,bytes.length,offset);
      const complete=bytes.subarray(0,bytesRead).lastIndexOf(10)+1;
      if (!complete) return [];
      offset+=complete;
      const events: SessionEvent[]=[];
      for (const line of bytes.subarray(0,complete).toString('utf8').split('\n')) {
        try {const event=JSON.parse(line) as SessionEvent;if(event.seq>afterSeq)events.push(event);}catch{/* incomplete or corrupt records are never events */}
      }
      return events;
    // The batch is read and the offset moved past it: a failed close must not lose it.
    } finally {await handle.close().catch(() => undefined);}
  };
  let pending: Promise<unknown> = Promise.resolve();
  return (afterSeq: number): Promise<SessionEvent[]> => {
    const result = pending.then(() => read(afterSeq));
    pending = result.then(() => undefined, () => undefined);
    return result;
  };
}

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

const toTurn = (turn: Turn): Omit<ThreadTurn, 'context'> => ({
  n: turn.n, request: turn.request, startedAt: turn.startedAt, endedAt: turn.endedAt ?? null, outcome: turn.outcome ? threadStatus(turn.outcome) : null,
  agent: turn.agent ?? null, agentName: turn.agent ? agentById(turn.agent)?.name ?? turn.agent : null,
});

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
/** What every project's handler shares: the agents on this computer are the same for all of them. */
interface Shared {
  chats: ChatDeps;
  /** Terminal windows and the Git installer: the steps the desktop app does for the person. */
  system: SystemDeps;
  /** One check: its time and its result travel together, so overlapping refreshes keep their own. */
  statuses(refresh: boolean): { at: number; statuses: Promise<AgentStatus[]> };
  trusted: Set<string>;
}

/** The routes of one project: `where.root` is that project's folder. */
function projectApi(where: AppWhere, deps: SessionDeps, shared: Shared) {
  const { statuses, trusted } = shared;
  const chatWhere = { root: where.root, dataDir: where.dataDir };
  // Approvals write into the person's project, one at a time.
  let approvals: Promise<unknown> = Promise.resolve();

  async function agents(refresh: boolean): Promise<AgentsResponse> {
    const check = statuses(refresh);
    const [list, report] = [await check.statuses, usageReport({ dataDir: where.dataDir })];
    const usage = new Map(report.agents.map(agent => [agent.id, agent]));
    return { checkedAt: new Date(check.at).toISOString(), agents: list.map(status => toAgent(status, usage.get(status.id))) };
  }

  async function overview(): Promise<Overview> {
    let root: string | null = null;
    let branch: string | null = null;
    let problem: string | undefined;
    let problemCode: string | undefined;
    try {
      root = await projectOf(where.root);
      const head = (await exec('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: root })).stdout.trim();
      branch = head === 'HEAD' ? null : head;
    } catch (error) {
      ({ error: problem, code: problemCode } = appError(error));
    }
    const others = new Map<string, number>();
    if (root) {
      for (const session of await listSessions(where, deps, { all: true })) if (session.project !== root) others.set(session.project, (others.get(session.project) ?? 0) + 1);
    }
    return {
      version: where.version,
      project: { root, name: path.basename(root ?? where.root), branch, ...(problem ? { problem } : {}), ...(problemCode ? { problemCode } : {}) },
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
      turnsList: turns.map(turn => {
        // A turn given context saved the person's own words apart from the request the agent got.
        const saved = readTurnContext(where.dataDir, session.id, turn.n);
        return { ...toTurn(turn), request: saved ? saved.words : turn.request, context: saved?.context ?? null };
      }),
      checkpoint: checkpoint ? {
        turn: checkpoint.turn, status: threadStatus(checkpoint.status), goal: checkpoint.goal, lastRequest: checkpoint.lastRequest, branch: checkpoint.branch,
        worktree: checkpoint.worktree, changed: checkpoint.changed, commits: checkpoint.commits, lastMessage: checkpoint.lastMessage, next: checkpoint.next, at: checkpoint.at,
      } : null,
      decision,
      queue: readQueue(where, session.id),
    };
  }

  /**
   * Settles an approval left half done by a process that stopped between
   * writing the files and recording the decision (see decisions.ts).
   * Returns why approval must wait, when the project cannot tell.
   */
  async function settleInterrupted(sessionId: string, project: string, load: () => Promise<FullChange>): Promise<string | null> {
    const pending = withDecisions(where.dataDir, store => store.pending(sessionId));
    if (!pending) return null;
    const generation = withDecisions(where.dataDir, store => store.pendingKey(sessionId));
    const settle = (action: 'finish' | 'drop') => withDecisions(where.dataDir, store => store.settle(sessionId, generation, action)) ? null : 'This change is being applied now';
    // By this process or another acp ui on the same data folder: never settled underneath it.
    if (withDecisions(where.dataDir, store => store.beingWritten(sessionId))) return 'This change is being applied now';
    // Settled from what the approval recorded, so a removed worktree does not matter.
    const recovery = withDecisions(where.dataDir, store => store.recovery(sessionId));
    if (recovery) {
      // Finished only when the project holds exactly the reviewed result; dropped only when it is exactly as it was before.
      if (await holdsResult(project, recovery.result)) { return settle('finish'); }
      if (await holdsResult(project, recovery.before)) { return settle('drop'); }
    } else {
      const full=await load();
      if (pending.revision !== full.changes.revision || !full.patch.length) return 'An earlier approval needs its original worktree revision to settle';
      // A record made before approvals kept their before and after: judged from the worktree's change.
      if (await holdsResult(project, full.result)) { return settle('finish'); }
      if (!(await checkApplies(project, full.patch))) { return settle('drop'); }
    }
    return 'An earlier approval stopped part way and your project no longer matches either side of it. Check the files it lists, then reject or approve again from a clean state';
  }

  async function review(ref: string): Promise<Review & { patch: Buffer; fullDiff: string; result: FullChange['result'] }> {
    const { session } = await showSession(where, ref, deps);
    let full: FullChange | undefined;
    const load = async () => full ??= await readChanges(session.worktree, session.base, session.branch);
    const interrupted = await settleInterrupted(session.id, session.project, load);
    const snapshot = await load();
    const { changes, patch, gitlinks } = snapshot;
    const decision = withDecisions(where.dataDir, store => store.get(session.id));
    const overlap = await projectEditsIn(session.project, touchedPaths(changes.files));
    const secrets = patch.length ? findSecrets(addedLines(patch.toString('utf8'))) : [];
    const applies = patch.length && !decision ? await checkApplies(session.project, patch, snapshot.before) : null;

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
    return { thread: toSummary(session, decision), changes, evidence: { checks, agentSays: session.checkpoint?.lastMessage || null, blockedBy }, decision, queued: readQueue(where, session.id).messages.length, patch, fullDiff: snapshot.fullDiff, result: snapshot.result };
  }

  const publicReview = ({ patch: _patch, fullDiff: _fullDiff, result: _result, ...rest }: Awaited<ReturnType<typeof review>>): Review => rest;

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
      let decision!: ReviewDecision;
      if (verdict === 'approved') {
        if (current.evidence.blockedBy) throw new HttpError(409, current.evidence.blockedBy);
        const applied = current.changes.files.map(file => file.path);
        const release = markApplying(where.dataDir, id);
        let generation: string | undefined;
        try {
          const project = (await showSession(where, ref, deps)).session.project;
          // One approval writes into this project at a time, whichever server writes it (project-lock.ts).
          await withProjectLock(project, async lock => {
            // Recorded before the files are written, with each path's state before and after, so a stop in between is settled later from this record alone.
            const paths = current.result.map(item => item.path);
            const before = await stateOf(project, paths);
            const result = current.result;
            generation = withDecisions(where.dataDir, store => store.begin(id, { revision, note, applied, result, before }));
            // From here follow-ups are refused; one that started before must not be running.
            const { session } = await showSession(where, ref, deps);
            const latest=await readChanges(session.worktree,session.base,session.branch);
            const preimageProblem=await checkApplies(project,current.patch,latest.before);
            // A queued turn can also have run whole since the changes were read:
            // the thread would close with its work left out.
            if (session.status === 'working' || session.turns !== current.thread.turns) {
              withDecisions(where.dataDir, store => store.drop(id));
              throw new HttpError(409, 'The agent has worked again since you reviewed this. Review its new changes when it finishes');
            }
            if (latest.changes.revision !== revision || preimageProblem) {
              withDecisions(where.dataDir, store => store.drop(id));
              throw new HttpError(409, latest.changes.revision !== revision || !preimageProblem ? 'The turn or reviewed input changed during approval. Review the latest changes again' : preimageProblem);
            }
            let failure: unknown;
            // Git is recorded before it can write, so a server killed meanwhile leaves the record to Git until it exits.
            const writing = generation;
            try { await applyToProject(session.project, current.patch, { onStarted: pid => { lock.setWriter(pid); withDecisions(where.dataDir, store => store.recordWriter(id, writing, pid)); } }); } catch (error) { failure = error; }
            if (await holdsResult(session.project, result)) {
              decision = withDecisions(where.dataDir, store => store.finish(id));
            } else if (await holdsResult(session.project, before)) {
              // Nothing was written: the approval did not happen.
              withDecisions(where.dataDir, store => store.drop(id));
              throw new HttpError(409, `It could not be written to your project: ${failure instanceof Error ? failure.message.split('\n')[0] : 'the files did not match the review'}`);
            } else {
              // Part of it may be written. The record stays, so the next look can settle it.
              throw new HttpError(409, `Writing it stopped part way. Check ${applied.join(', ')}; the review will settle it once the files are either back as they were or fully changed`);
            }
          }).catch(error => { throw error instanceof HttpError || (error as { status?: number }).status !== 409 ? error : new HttpError(409, (error as Error).message); });
        } finally {
          // A row still applying here is a partial write: other servers may now settle it.
          // Only once this request recorded the approval, and only that record.
          const mine = generation;
          settleWriter(() => { if (mine) withDecisions(where.dataDir, store => store.writerDone(id, mine)); }, release);
        }
      } else {
        decision = { verdict, revision, note, applied: [], at: new Date().toISOString() };
        // The same rule as approval: a follow-up admitted since the review wins, and the reject is refused.
        if (!withDecisions(where.dataDir, store => store.rejectIfIdle(id, decision, current.thread.turns))) throw new HttpError(409, 'The agent has worked again since you reviewed this. Review its new changes when it finishes');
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
    let localBytes = 0;
    try {
      for (const entry of fs.readdirSync(path.join(root, '.acp', 'local'), { withFileTypes: true })) {
        local++;
        if (entry.isFile()) localBytes += fs.statSync(path.join(root, '.acp', 'local', entry.name)).size;
      }
    } catch { /* none yet */ }
    const layers: MemoryLayer[] = [
      { layer: 'user', title: 'You', where: userFile, inGit: false, bytes: user.bytes, summary: user.bytes === null ? 'Not set up' : plural(user.lines, 'line') },
      { layer: 'project', title: 'Project', where: '.acp/knowledge.md', inGit: true, bytes: knowledge.bytes, summary: knowledge.bytes === null ? 'Not set up' : plural(knowledge.lines, 'line') },
      { layer: 'rule', title: 'Folder rules', where: '.acp/rules/', inGit: true, bytes: null, summary: plural(project.rules.length, 'rule') },
      { layer: 'task', title: 'Task', where: '.acp/local/ and thread checkpoints', inGit: false, bytes: local ? localBytes : null, summary: plural(local, 'local file') },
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

  async function capabilities(): Promise<Capabilities> {
    const root = await projectRoot();
    const record = loadRecord(root);
    return {
      commands: slashEntries(root).filter(entry => entry.kind === 'command').map((entry): SlashEntry => ({ ...entry, source: entry.source ?? null })),
      skills: availableSkills(root).map(skill => ({
        name: skill.name,
        summary: skill.summary,
        source: skill.repository !== 'this project' ? 'built in' : record.skills[skill.name]?.from ?? 'this project',
      })),
      mcp: Object.entries(loadAllMcp(root)).map(([name, server]) => ({ name, from: server.from, transport: server.transport })),
    };
  }

  /** Folders inside the project, relative to its root, for picking context. */
  async function projectFolders(relative: string): Promise<FolderListing> {
    const root = await projectRoot();
    const clean = relative.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    const full = path.resolve(root, clean);
    if (path.isAbsolute(relative) || (full !== root && !full.startsWith(root + path.sep))) throw new HttpError(400, `${relative} is not inside this project`);
    // A link inside the project can lead anywhere; only where it really leads counts.
    if (!insideReally(root, full)) throw new HttpError(400, `${relative} leads outside this project`);
    const rel = (target: string) => path.relative(root, target).split(path.sep).join('/');
    return { path: rel(full), parent: full === root ? null : rel(path.dirname(full)), entries: listFolders(full, rel) };
  }

  function stream(request: http.IncomingMessage, response: http.ServerResponse, ref: string, after: number, first: ThreadSummary) {
    // No connection header of its own: under the desktop app the server's Connection: close must stand (src/cli/ui.ts).
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
    let seq = after;
    const readNewEvents=createEventReader(eventsFile(where.dataDir,first.id));
    let waiting: SessionEvent[]=[];
    let next = 0;
    let last = '';
    let closed = false;
    // A slow reader: nothing more is written until it has taken what it was sent.
    let full = false;
    const timers: NodeJS.Timeout[] = [];
    const end = () => {
      if (closed) return;
      closed = true;
      for (const timer of timers) clearInterval(timer);
      response.off('drain', drained);
    };
    const drained = () => { full = false; };
    response.on('drain', drained);
    response.on('close', end);
    request.on('close', end);
    if (request.destroyed || response.destroyed || response.writableEnded) { end(); return; }
    const write = (text: string) => {
      if (closed || full) return false;
      if (!response.write(text)) full = true;
      return true;
    };
    const send = (message: StreamMessage, id?: number) => write(`${id !== undefined ? `id: ${id}\n` : ''}data: ${JSON.stringify(message)}\n\n`);
    const tick = async () => {
      if (closed || full) return;
      if (next >= waiting.length) { waiting = await readNewEvents(seq); next = 0; }
      // An index, not shift(): shifting moves the rest of a long replay after every event.
      while (next < waiting.length) {
        const event=waiting[next];
        // Unsent events wait for the next tick; a reconnect resumes from the last id with Last-Event-ID.
        if (!send({ type: 'event', event: toEvent(event) }, event.seq)) return;
        seq = event.seq;
        next++;
      }
      try {
        const session = (await showSession(where, ref, deps)).session;
        const thread = toSummary(session, withDecisions(where.dataDir, store => store.get(session.id)));
        const queue = readQueue(where, session.id);
        const key = `${thread.status}|${thread.updatedAt}|${thread.turns}|${thread.decided}|${thread.agent}|${JSON.stringify(queue)}`;
        if (key !== last && send({ type: 'thread', thread, queue })) last = key;
      } catch { /* read again next time */ }
    };
    let busy = false;
    const poll = () => {
      if (busy) return;
      busy = true;
      void tick().catch(() => { /* Retry a transient log-read failure on the next poll. */ }).finally(() => { busy = false; });
    };
    timers.push(setInterval(poll, 400));
    // Proxies close a quiet connection; a comment line keeps it open.
    timers.push(setInterval(() => { write(': keep-alive\n\n'); }, 15_000));
    poll();
  }

  return async (request: http.IncomingMessage, response: http.ServerResponse, url: URL): Promise<boolean> => {
    if (!url.pathname.startsWith(`${API_PREFIX}/`)) return false;
    const parts = url.pathname.slice(API_PREFIX.length + 1).split('/').filter(Boolean).map(decodeURIComponent);
    const [area, ref, action, item, verb] = parts;
    try {
      if (request.method === 'GET') {
        if (area === 'overview' && !ref) return json(response, 200, await overview()), true;
        if (area === 'agents' && !ref) return json(response, 200, await agents(url.searchParams.get('refresh') === '1')), true;
        if (area === 'memory' && !ref) return json(response, 200, await memory()), true;
        if (area === 'memory' && ref === 'resolve') return json(response, 200, await resolved(url.searchParams.get('file') ?? '')), true;
        if (area === 'capabilities' && !ref) return json(response, 200, await capabilities()), true;
        if (area === 'folders' && !ref) return json(response, 200, await projectFolders(url.searchParams.get('path') ?? '')), true;
        if (area === 'slash' && !ref) return json(response, 200, { entries: slashEntries(where.root).map((entry): SlashEntry => ({ ...entry, source: entry.source ?? null })) }), true;
        if (area === 'chats' && !ref) {
          const query = url.searchParams.get('q');
          if (query !== null) return json(response, 200, { hits: searchChats(chatWhere, query) } satisfies ChatSearchResponse), true;
          return json(response, 200, { chats: await findChats(chatWhere, shared.chats) } satisfies ChatsResponse), true;
        }
        if (area === 'chats' && ref && !action) {
          const detail = showChat(chatWhere, ref);
          if (!detail) throw new HttpError(404, `${ref} is not an imported chat. Import it first`);
          return json(response, 200, detail satisfies ChatDetail), true;
        }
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
        if (area === 'threads' && ref && action === 'output') {
          const { session } = await showSession(where, ref, deps);
          return json(response, 200, threadOutput(outputFile(where.dataDir, session.id))), true;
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
        if (area === 'agents' && ref && (action === 'connect' || action === 'install')) {
          const agent = agentById(ref);
          if (!agent) throw new HttpError(404, `Unknown agent "${ref}". Use one of: ${AGENTS.map(candidate => candidate.id).join(', ')}`);
          // With open, the agent's own installer or sign-in runs in a terminal window the app opens,
          // so the person types nothing; the command is still returned for when none could open.
          const own = action === 'install' ? agent.install : agent.signInArgs ? signInCommand(agent) : null;
          const opened = input.open === true && own ? await shared.system.openTerminal(own) : false;
          const command = action === 'install' ? agent.install : `acp connect ${agent.id}`;
          return json(response, 200, { command, steps: action === 'install' ? null : agent.signInSteps ?? null, opened } satisfies ConnectResponse), true;
        }
        if (area === 'memory' && ref === 'init' && !action) {
          initProjectMemory(await projectRoot());
          return json(response, 200, await memory()), true;
        }
        if (area === 'memory' && ref === 'accept' && !action) {
          const name = optionalString(input.name, 'name');
          if (!name) throw new HttpError(400, 'Name the proposal to accept');
          const root = await projectRoot();
          if (!listProposals(root).some(proposal => proposal.name === name)) throw new HttpError(404, `No proposal called "${name}"`);
          acceptProposal(root, name);
          return json(response, 200, await memory()), true;
        }
        if (area === 'git' && ref === 'install' && !action) return json(response, 200, { started: await shared.system.installGit() }), true;
        if (area === 'chats' && ref === 'import' && !action) {
          const ids = input.ids;
          if (ids !== 'all' && !(Array.isArray(ids) && ids.length > 0 && ids.every(id => typeof id === 'string'))) throw new HttpError(400, 'ids must be a list of chat ids, or "all"');
          return json(response, 200, await importChats(chatWhere, ids as ImportChatsRequest['ids'], shared.chats) satisfies ImportChatsResponse), true;
        }
        if (area === 'usage' && ref === 'refresh') {
          await refreshUsage({ dataDir: where.dataDir }, { rpc: rpcSession, now: () => new Date() });
          return json(response, 200, await agents(false)), true;
        }
        if (area === 'threads' && !ref) {
          const mode = input.mode ?? 'ask';
          if (mode !== 'ask' && mode !== 'edit') throw new HttpError(400, 'mode must be "ask" or "edit"');
          const words = optionalString(input.request, 'request') ?? '';
          const context = resolveContext(await projectRoot(), where.dataDir, input.context);
          const session = await startSession(where, {
            agent: optionalString(input.agent, 'agent') ?? '',
            request: context && words.trim() ? `${words.trim()}${contextBlock(context)}` : words,
            name: optionalString(input.name, 'name'),
            model: optionalString(input.model, 'model'),
            mode,
            // Chosen folders also pick the path rules the agent is given.
            files: context?.folders ?? [],
            // Saved before the agent starts, so a turn never runs without the record the page shows it from.
            prepare: context ? async (worktree, id) => {
              await prepareTurnContext(worktree, where.dataDir, id, 1, context, words, { agent: optionalString(input.agent, 'agent') });
            } : undefined,
          }, deps);
          return json(response, 201, toSummary(session)), true;
        }
        if (area === 'threads' && ref && action === 'messages') {
          // A decided thread is closed: more work there could never be approved.
          // Taken in turn with approvals, so a follow-up and an approval are never both let in.
          // sendFollowUp refuses a closed thread whichever API it comes through.
          const message = { text: optionalString(input.text, 'text') ?? '', agent: optionalString(input.agent, 'agent'), model: optionalString(input.model, 'model'), context: input.context };
          const followUp = async () => input.queue === true
            ? sendOrQueue(where, ref, message, deps)
            : { session: await sendMessage(where, ref, message, deps), queued: false };
          const turn = approvals.then(followUp, followUp);
          approvals = turn.catch(() => {});
          const { session, queued } = await turn;
          return json(response, 200, { ...toSummary(session), queued, queue: readQueue(where, session.id) } satisfies SentMessage), true;
        }
        if (area === 'threads' && ref && action === 'queue' && item) {
          if (item === 'resume' && !verb) return json(response, 200, await resumeQueue(where, ref, deps)), true;
          if (verb === 'remove') return json(response, 200, await removeQueued(where, ref, item)), true;
          if (verb === 'move') {
            const { direction } = input;
            if (direction !== 'up' && direction !== 'down') throw new HttpError(400, 'direction must be "up" or "down"');
            return json(response, 200, await moveQueued(where, ref, item, direction)), true;
          }
          if (verb === 'edit') {
            if (!Number.isInteger(input.revision)) throw new HttpError(400, 'Name the revision you edited');
            return json(response, 200, await editQueued(where, ref, item, { text: optionalString(input.text, 'text') ?? '', revision: input.revision as number })), true;
          }
          return false;
        }
        if (area === 'threads' && ref && action === 'stop') return json(response, 200, toSummary(await stopSession(where, ref, deps))), true;
        if (area === 'threads' && ref && action === 'decision') return json(response, 200, await decide(ref, input)), true;
        return false;
      }
      return false;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      json(response, error instanceof HttpError || error instanceof ContextError ? error.status : error instanceof NotNow ? 409 : statusFor(message), appError(error));
      return true;
    }
  };
}

/**
 * The app's API for every project on the sidebar. Project routes, uploads
 * and folder browsing are answered here; everything else goes to the
 * handler of the project named by `?project=<id>`, or of the folder `acp ui`
 * started in when none is named.
 */
export function createAppApi(given: AppWhere, deps: SessionDeps, trusted: Set<string> = new Set(), chats: ChatDeps = realChatDeps(), system: SystemDeps = realSystem()) {
  // Requests are answered on one thread: never wait long for a session lock.
  const where: AppWhere = { busyMs: SERVER_BUSY_MS, ...given };
  let agentsCache: { at: number; statuses: Promise<AgentStatus[]> } | undefined;
  const shared: Shared = {
    chats,
    system,
    trusted,
    statuses(refresh) {
      if (refresh || !agentsCache || Date.now() - agentsCache.at > AGENTS_FRESH_MS) {
        const entry = { at: Date.now(), statuses: listAgents(deps.run) };
        agentsCache = entry;
        // A failed check clears only itself, never a newer one.
        entry.statuses.catch(() => { if (agentsCache === entry) agentsCache = undefined; });
      }
      return agentsCache;
    },
  };
  const handlers = new Map<string, ReturnType<typeof projectApi>>();
  const handlerFor = (root: string) => {
    let handler = handlers.get(root);
    if (!handler) handlers.set(root, handler = projectApi({ ...where, root }, deps, shared));
    return handler;
  };

  /** The folder acp ui started in, as a repository root, or null outside Git. */
  let home: Promise<string | null> | undefined;
  const homeRoot = () => (home ??= repositoryRoot(where.root));

  async function projects(): Promise<ProjectEntry[]> {
    const current = await homeRoot();
    const listed = withRegistry(where.dataDir, registry => {
      if (current && !registry.has(current)) registry.add(current);
      return registry.list();
    });
    const counts = new Map<string, number>();
    for (const session of await listSessions(where, deps, { all: true })) counts.set(session.project, (counts.get(session.project) ?? 0) + 1);
    // The current project first, then the others in the order they were added.
    return listed
      .map(({ id, root }) => ({ id, root, name: path.basename(root), current: root === current, exists: fs.existsSync(root), threads: counts.get(root) ?? 0 }))
      .sort((a, b) => Number(b.current) - Number(a.current));
  }

  /** The folder a step is for: the one given, or the folder acp opened in. */
  function folderFor(input: Record<string, unknown>): string {
    const raw = optionalString(input.path, 'path')?.trim();
    const folder = raw ? expandHome(raw) : where.root;
    if (!path.isAbsolute(folder)) throw new HttpError(400, 'Give the full path of the folder, such as ~/code/my-app');
    if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) throw new HttpError(400, `There is no folder at ${raw ?? folder}`);
    return folder;
  }

  /** Makes a folder a Git repository: the desktop app's button for `git init`. */
  async function gitInit(input: Record<string, unknown>): Promise<{ root: string }> {
    const folder = folderFor(input);
    // Never a repository inside another: the folder would become part of that one's history.
    const inside = await repositoryRoot(folder);
    if (inside) throw new HttpError(409, `${folder} is already in the Git repository at ${inside}`);
    await exec('git', ['init'], { cwd: folder });
    home = undefined;
    return { root: (await repositoryRoot(folder)) ?? folder };
  }

  /**
   * A repository's first commit, empty, so a thread has one to start from.
   * Empty on purpose: committing the folder's files would put whatever is
   * there, secrets included, into history without the person choosing it.
   */
  async function firstCommit(input: Record<string, unknown>): Promise<{ root: string }> {
    const root = await repositoryRoot(folderFor(input));
    if (!root) throw new HttpError(400, 'That folder is not a Git repository yet');
    const has = await exec('git', ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { cwd: root }).then(() => true, () => false);
    if (has) throw new HttpError(409, 'This repository already has a commit');
    // The person's own name and email when Git has them; otherwise this one commit is signed as acp.
    const named = await exec('git', ['config', 'user.email'], { cwd: root }).then(result => Boolean(result.stdout.trim()), () => false);
    const identity = named ? [] : ['-c', 'user.name=acp', '-c', 'user.email=acp@localhost'];
    await exec('git', [...identity, 'commit', '--allow-empty', '--no-verify', '-m', 'First commit'], { cwd: root });
    return { root };
  }

  async function addProject(input: Record<string, unknown>): Promise<ProjectEntry> {
    const raw = optionalString(input.path, 'path')?.trim() ?? '';
    const folder = expandHome(raw);
    if (!path.isAbsolute(folder)) throw new HttpError(400, 'Give the full path of the folder, such as ~/code/my-app');
    if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) throw new HttpError(400, `There is no folder at ${raw}`);
    const root = await repositoryRoot(folder);
    if (!root) throw forApp(new HttpError(400, `${raw} is not a Git repository. acp keeps each thread in its own Git worktree; run git init there first`), 'not-git', `${raw} is not a Git repository. acp keeps each thread in its own Git worktree.`);
    await projects();
    if (withRegistry(where.dataDir, registry => registry.has(root))) throw new HttpError(409, `${path.basename(root)} is already on the list`);
    withRegistry(where.dataDir, registry => registry.add(root));
    return (await projects()).find(entry => entry.root === root)!;
  }

  async function cloneProject(input: Record<string, unknown>): Promise<ProjectEntry> {
    const url = optionalString(input.url, 'url')?.trim() ?? '';
    const problem = cloneAddressProblem(url);
    if (problem) throw new HttpError(400, problem);
    const parent = expandHome(optionalString(input.parent, 'parent')?.trim() ?? '');
    if (!path.isAbsolute(parent) || !fs.existsSync(parent) || !fs.statSync(parent).isDirectory()) throw new HttpError(400, 'Choose an existing folder to clone into');
    const target = path.join(parent, cloneFolderName(url));
    // Made here, and only if it is not there: the folder then belongs to this
    // request, so a failed clone removes only its own folder, never one
    // another request made at the same time.
    try { fs.mkdirSync(target); } catch { throw new HttpError(409, `${target} already exists`); }
    try {
      await cloneInto(url, target);
    } catch (error) {
      fs.rmSync(target, { recursive: true, force: true });
      const stderr = (error as { stderr?: string }).stderr ?? '';
      throw new HttpError(400, `Git could not clone it: ${stderr.trim().split('\n').pop() || (error instanceof Error ? error.message : String(error))}`);
    }
    const root = (await repositoryRoot(target)) ?? target;
    withRegistry(where.dataDir, registry => registry.add(root));
    return (await projects()).find(entry => entry.root === root)!;
  }

  function browse(input: string): FolderListing {
    const folder = path.resolve(expandHome(input || '~'));
    if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) throw new HttpError(400, `There is no folder at ${input}`);
    const parent = path.dirname(folder);
    return { path: folder, parent: parent === folder ? null : parent, entries: listFolders(folder, full => full) };
  }

  return async (request: http.IncomingMessage, response: http.ServerResponse, url: URL): Promise<boolean> => {
    if (!url.pathname.startsWith(`${API_PREFIX}/`)) return false;
    const [area, ref, action] = url.pathname.slice(API_PREFIX.length + 1).split('/').filter(Boolean).map(decodeURIComponent);
    try {
      if (area === 'projects' || area === 'attachments' || (area === 'folders' && url.searchParams.get('scope') !== 'project')) {
        if (request.method === 'GET' && area === 'projects' && !ref) return json(response, 200, { projects: await projects() }), true;
        if (request.method === 'GET' && area === 'folders') return json(response, 200, browse(url.searchParams.get('path') ?? '')), true;
        if (request.method !== 'POST') return false;
        const refusal = writeRefusal(request, trusted);
        if (refusal) return json(response, refusal[0], { error: refusal[1] }), true;
        const input = await readBody(request);
        if (area === 'attachments' && !ref) return json(response, 201, saveAttachment(where.dataDir, input)), true;
        if (area === 'projects' && !ref) return json(response, 201, await addProject(input)), true;
        if (area === 'projects' && ref === 'clone') return json(response, 201, await cloneProject(input)), true;
        if (area === 'projects' && ref === 'git-init' && !action) return json(response, 200, await gitInit(input)), true;
        if (area === 'projects' && ref === 'first-commit' && !action) return json(response, 200, await firstCommit(input)), true;
        if (area === 'projects' && ref && action === 'remove') {
          const entry = (await projects()).find(candidate => candidate.id === ref);
          if (!entry) throw new HttpError(404, 'No such project on the list');
          if (entry.current) throw new HttpError(400, 'The folder acp opened in stays on the list');
          // Imported chats leave with the project: kept, they would show in a different repository added later at this folder.
          // Dropped first, so if that fails the project stays on the list and removing it can be tried again.
          forgetChats({ root: entry.root, dataDir: where.dataDir });
          withRegistry(where.dataDir, registry => registry.remove(ref));
          return json(response, 200, { projects: await projects() }), true;
        }
        return false;
      }
      const chosen = url.searchParams.get('project');
      let root = where.root;
      if (chosen) {
        const entry = (await projects()).find(candidate => candidate.id === chosen);
        if (!entry) throw new HttpError(404, 'No such project on the list. Add it first');
        if (!entry.exists) throw new HttpError(404, `${entry.root} is no longer there`);
        root = entry.root;
      }
      root = await repositoryRoot(root) ?? root;
      return await handlerFor(root)(request, response, url);
    } catch (error) {
      json(response, error instanceof HttpError || error instanceof ContextError ? error.status : 400, appError(error));
      return true;
    }
  };
}
