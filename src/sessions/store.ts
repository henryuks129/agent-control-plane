// Sessions and their turns, in ACP's SQLite file (ADR-0009 §7).
//
// Opened here rather than through the shared `Store`: the command that starts
// a session, the worker running each turn and the server all write at the
// same time from separate processes, so every connection waits for a lock
// instead of failing, and the checks that must not race (the limit, a unique
// name, one turn at a time) run inside one write transaction.

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { agentById, type AgentId, type RunMode } from '../providers/registry.js';
import { nextStep, type SessionCheckpoint } from './checkpoint.js';
import { SessionQuestions, type OpenQuestion, type Question } from './question-store.js';
import { keepWarnings, NoRoom, NotNow, SessionQueue, type NewQueued, type QueuedRef } from './queue-store.js';

export type SessionStatus = 'working' | 'needs you' | 'done' | 'stopped';

export interface Session {
  id: string;
  name: string;
  /** The project's folder. */
  project: string;
  agent: AgentId;
  model?: string;
  mode: RunMode;
  /** Files the first request was about; they chose the memory it was given. */
  files: string[];
  timeoutMinutes?: number;
  worktree: string;
  branch: string;
  /** The commit the worktree started from, to count the session's own commits. */
  base: string;
  /** The agent's own conversation ID. */
  agentSessionId?: string;
  /** A recorded conversation that is not resumed (see toSession). Kept so that taking a turn back loses nothing. */
  withheldSessionId?: string;
  status: SessionStatus;
  /** Why the session needs the person. */
  reason?: string;
  /** The background worker running the current turn. */
  pid?: number;
  /** The turn a stop was asked for, while ACP waits for its worker to end. */
  stopping?: number;
  /**
   * The process that opened the current turn and is starting its worker.
   * Until a worker is recorded, the turn belongs to it; if it exits first,
   * the turn can be released.
   */
  launcher?: number;
  /**
   * Names the opening of the current turn. A turn taken back gives its number
   * to the next one, so a worker is matched by this and not by the number.
   */
  launch?: string;
  createdAt: string;
  updatedAt: string;
  turns: number;
  checkpoint?: SessionCheckpoint;
  /** What the agent asked and the person has not answered. While the turn that asked is still open, more may be added. */
  question?: OpenQuestion;
}

export interface Turn {
  n: number;
  request: string;
  startedAt: string;
  endedAt?: string;
  exitCode?: number | null;
  outcome?: SessionStatus;
  /** The agent that ran this turn; a thread can move to another agent between turns. Unknown for turns recorded before that. */
  agent?: AgentId;
}

/** A turn's result as its worker reports it. */
export interface PendingResult { exitCode: number | null; status: Exclude<SessionStatus, 'working'>; reason?: string; checkpoint: SessionCheckpoint; /** The agent could not be started at all. */ notStarted?: true }

/** How a turn was ended, as written. */
export interface TurnEnd {
  status: Exclude<SessionStatus, 'working'>;
  reason?: string;
  /** The turn went well and left a question, so the session waits for the person. */
  asked?: true;
}

export type NewSession = Omit<Session, 'status' | 'reason' | 'pid' | 'stopping' | 'launcher' | 'launch' | 'createdAt' | 'updatedAt' | 'turns' | 'checkpoint' | 'question'>;

export class SessionStore {
  private db: DatabaseSync;
  /** The messages waiting for their turn. */
  readonly queue: SessionQueue;
  private questions: SessionQuestions;

  /**
   * `busyMs`: how long to wait for another process's write lock. Workers and
   * commands wait long; the server, which answers every request on one
   * thread, passes a short wait.
   */
  constructor(dataDir: string, options: { busyMs?: number; onOutdated?: () => void } = {}) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.db = new DatabaseSync(path.join(dataDir, 'acp.sqlite'));
    this.db.exec(`
      PRAGMA busy_timeout = ${Math.max(0, Math.floor(options.busyMs ?? 10_000))};
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, project TEXT NOT NULL, agent TEXT NOT NULL, model TEXT, mode TEXT NOT NULL,
        files TEXT NOT NULL, timeout_minutes INTEGER, worktree TEXT NOT NULL, branch TEXT NOT NULL, base TEXT NOT NULL,
        agent_session_id TEXT, status TEXT NOT NULL, reason TEXT, pid INTEGER,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, checkpoint TEXT,
        UNIQUE(project, name)
      );
      CREATE TABLE IF NOT EXISTS session_turns (
        session_id TEXT NOT NULL, n INTEGER NOT NULL, request TEXT NOT NULL, started_at TEXT NOT NULL,
        ended_at TEXT, exit_code INTEGER, outcome TEXT,
        PRIMARY KEY(session_id, n)
      );
    `);
    // Opening a file that is already up to date only reads, so it never
    // waits for another process's write lock. An older file is brought up to
    // date once, under the write lock, and every step is checked again there:
    // two ACPs opening an older file together both see what is missing, and
    // the second must not add it again.
    if (this.missing().length > 0) {
      // Tests use this to make two openers meet here.
      options.onOutdated?.();
      this.locked(() => { for (const step of this.missing()) step(); });
    }
    this.queue = new SessionQueue(this.db, work => this.locked(work));
    this.questions = new SessionQuestions(this.db);
  }

  /** The schema changes made after sessions were first released that this file still lacks. */
  private missing(): Array<() => void> {
    const columns = (table: string) => (this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(column => column.name);
    const exists = (type: string, name: string) => Boolean(this.db.prepare('SELECT 1 FROM sqlite_master WHERE type=? AND name=?').get(type, name));
    const steps: Array<() => void> = [];
    // Older rows leave these empty.
    if (!columns('session_turns').includes('agent')) steps.push(() => this.db.exec('ALTER TABLE session_turns ADD COLUMN agent TEXT'));
    const sessionColumns = columns('sessions');
    if (!sessionColumns.includes('stopping')) steps.push(() => this.db.exec('ALTER TABLE sessions ADD COLUMN stopping INTEGER'));
    if (!sessionColumns.includes('launcher')) steps.push(() => this.db.exec('ALTER TABLE sessions ADD COLUMN launcher INTEGER'));
    if (!sessionColumns.includes('launch')) steps.push(() => this.db.exec('ALTER TABLE sessions ADD COLUMN launch TEXT'));
    // The OpenCode conversation known to work in the session's worktree (see toSession).
    if (!sessionColumns.includes('placed_session_id')) steps.push(() => this.db.exec('ALTER TABLE sessions ADD COLUMN placed_session_id TEXT'));
    // A turn's result kept while its worker confirms the agent has exited.
    if (!columns('session_turns').includes('pending')) steps.push(() => this.db.exec('ALTER TABLE session_turns ADD COLUMN pending TEXT'));
    // 0 from when a worker takes a turn until it starts the agent, then 1. Empty: not known.
    if (!columns('session_turns').includes('agent_started')) steps.push(() => this.db.exec('ALTER TABLE session_turns ADD COLUMN agent_started INTEGER'));
    // The conversation ID chosen for a turn that starts one (see chooseSessionId).
    if (!columns('session_turns').includes('chosen_session_id')) steps.push(() => this.db.exec('ALTER TABLE session_turns ADD COLUMN chosen_session_id TEXT'));
    // Made by SessionQueue, which a file without the table has not met yet.
    if (exists('table', 'session_queue') && !columns('session_queue').includes('may_have_run')) steps.push(() => keepWarnings(this.db));
    // Ownership is kept apart from status: an older worker can clear the old
    // PID column before its descendants have released the worktree. Workers
    // recorded before the table existed are copied in once, when it is made.
    if (!exists('table', 'session_workers')) {
      steps.push(() => this.db.exec(`
        CREATE TABLE session_workers (session_id TEXT PRIMARY KEY, pid INTEGER NOT NULL);
        INSERT OR IGNORE INTO session_workers SELECT id, pid FROM sessions WHERE pid IS NOT NULL;
      `));
    }
    if (!exists('trigger', 'remember_session_worker')) {
      steps.push(() => this.db.exec(`
        CREATE TRIGGER remember_session_worker AFTER UPDATE OF pid ON sessions
          WHEN NEW.pid IS NOT NULL
          BEGIN INSERT OR REPLACE INTO session_workers(session_id,pid) VALUES(NEW.id,NEW.pid); END;
      `));
    }
    return steps;
  }

  close() { this.db.close(); }

  /** Runs `work` holding the write lock, so no other process changes sessions meanwhile. */
  private locked<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** Refuses when `limit` sessions are already working, not counting `except`. */
  checkRoom(limit: number, except?: string) {
    const busy = this.working().filter(session => session.id !== except);
    if (busy.length >= limit) {
      throw new NoRoom(`${busy.length} session${busy.length === 1 ? ' is' : 's are'} already working: ${busy.map(session => session.name).join(', ')}. `
        + 'Wait for one to finish, stop one with: acp stop <name>, or raise the limit with ACP_SESSION_LIMIT.');
    }
  }

  /**
   * Records a new session and its first turn. Refused when the limit is
   * reached or the name is taken. `launcher`: the process that will start the
   * turn's worker.
   */
  create(session: NewSession, request: string, limit: number, launcher: number = process.pid): Session {
    const now = new Date().toISOString();
    return this.locked(() => {
      this.checkRoom(limit);
      if (this.nameTaken(session.project, session.name)) throw new Error(`A session called "${session.name}" already exists in this project.`);
      this.db.prepare(`INSERT INTO sessions(id,name,project,agent,model,mode,files,timeout_minutes,worktree,branch,base,agent_session_id,status,launcher,launch,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'working',?,?,?,?)`).run(
        session.id, session.name, session.project, session.agent, session.model ?? null, session.mode, JSON.stringify(session.files),
        session.timeoutMinutes ?? null, session.worktree, session.branch, session.base, session.agentSessionId ?? null, launcher, newLaunch(), now, now);
      this.db.prepare('INSERT INTO session_turns(session_id,n,request,started_at,agent) VALUES(?,1,?,?,?)').run(session.id, request, now, session.agent);
      return this.get(session.id)!;
    });
  }

  /**
   * Records a follow-up and marks the session working. With `agent`, the
   * session moves to that agent, which starts a conversation of its own:
   * the other agent's conversation ID means nothing to it. With `queued`,
   * the turn is for that waiting message, taken in the same transaction: two
   * processes starting it at once cannot both succeed. `answering`: the open
   * question the turn answers, which is the only turn that may start then.
   */
  openTurn(id: string, request: string, limit: number, change: { agent?: AgentId; model?: string } = {}, launcher: number = process.pid, queued?: QueuedRef, answering?: string): Session {
    const now = new Date().toISOString();
    return this.locked(() => {
      const session = this.get(id);
      if (!session) throw new Error(`No session "${id}".`);
      // Read under the lock an approval is recorded with, so a turn and an
      // approval can never both start.
      const closed = this.closed(id);
      if (closed) throw new NotNow(closed);
      if (session.status === 'working') throw new NotNow(`${session.name} is still working. Follow it with: acp follow ${session.name}, or stop it with: acp stop ${session.name}`);
      if (answering !== session.question?.id) {
        throw new NotNow(answering ? 'That question is no longer open: it was answered or cancelled' : `${session.name} is waiting for your answer. Answer its question first, or stop the session to cancel it`);
      }
      this.checkRoom(limit, id);
      if (answering) this.questions.take(answering, session.turns + 1, session);
      if (queued) this.queue.take(id, queued, session.turns + 1, session);
      this.db.prepare('INSERT INTO session_turns(session_id,n,request,started_at,agent) VALUES(?,?,?,?,?)').run(id, session.turns + 1, request, now, change.agent ?? session.agent);
      this.db.prepare("UPDATE sessions SET status='working',reason=NULL,pid=NULL,launcher=?,launch=?,updated_at=? WHERE id=?").run(launcher, newLaunch(), now, id);
      if (change.agent) this.db.prepare('UPDATE sessions SET agent=?,model=?,agent_session_id=NULL WHERE id=?').run(change.agent, change.model ?? null, id);
      // Another model of the same agent carries on the same conversation.
      else if (change.model) this.db.prepare('UPDATE sessions SET model=? WHERE id=?').run(change.model, id);
      return this.get(id)!;
    });
  }

  /** Why the thread takes no more messages: its change was decided, or is being applied. Undefined while it is open. */
  closed(id: string): string | undefined {
    // The table belongs to app/decisions.ts, which makes it on first use.
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='thread_decisions'").get()) return undefined;
    const row = this.db.prepare('SELECT verdict FROM thread_decisions WHERE session_id=?').get(id) as { verdict: string } | undefined;
    return row && `This thread's change was ${row.verdict}, so the thread is closed. Start a new thread to carry on`;
  }

  /**
   * Adds a message to the session's queue if it has to wait: the agent is
   * working, it asked something that is not answered yet, or earlier messages
   * are about to start. False when it can start now. Decided under the lock, so a turn that ends meanwhile either sees
   * the message or lets it start.
   */
  enqueue(id: string, message: NewQueued): boolean {
    return this.locked(() => {
      const closed = this.closed(id);
      if (closed) throw new NotNow(closed);
      const session = this.get(id);
      if (session?.status !== 'working' && !session?.question && !this.queue.next(id)) return false;
      this.queue.add(id, message);
      return true;
    });
  }

  /**
   * Puts right what no turn's end could: pauses every queue that waited
   * through a restart (`restartedAt`), settles messages whose turn an older
   * ACP ended, and pauses what waited behind a turn it ended badly. Decided under the lock, so a Resume that has just been
   * given is not undone. Only reads when there is nothing to do.
   */
  settleQueues(restartedAt: number) {
    const time = new Date(restartedAt).toISOString();
    if (this.queue.agreedBefore(time).length === 0 && this.queue.stranded().length === 0 && this.queue.unheld().length === 0) return;
    this.locked(() => {
      for (const { sessionId, turn, outcome } of this.queue.stranded()) {
        // It ran, or the person stopped it: either way it is not sent again.
        if (outcome === 'done' || outcome === 'stopped') { this.queue.delivered(sessionId, turn); continue; }
        this.queue.putBackUnsure(sessionId, turn);
        this.queue.hold(sessionId, 'not-started');
      }
      // After the stranded ones, whose own note says more; before the restart,
      // which says less than why the turn ended.
      for (const { sessionId, outcome } of this.queue.unheld()) {
        this.queue.hold(sessionId, outcome === 'stopped' ? 'stopped' : 'failed', this.get(sessionId)?.reason ?? null);
      }
      for (const id of this.queue.agreedBefore(time)) this.queue.hold(id, 'restarted');
    });
  }

  /** The idle sessions whose next message may start, the one idle longest first. */
  startable(): Session[] {
    return this.queue.ready().map(id => this.get(id)).filter((session): session is Session => session !== undefined && session.status !== 'working' && !session.question && !this.closed(session.id))
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
  }

  /** Records what the agent asks. Refused unless turn `n`, as opened by `launch`, is still going on: an agent that outlives its turn asks for nobody. */
  ask(id: string, n: number, launch: string, questions: Question[]) {
    this.locked(() => {
      const session = this.get(id);
      if (!session || session.launch !== launch || session.stopping === n || !this.turnOpen(id, n)) throw new Error('This turn is over, so its question cannot be asked.');
      this.questions.add(id, n, questions);
      // The agent asked from inside the conversation, so it exists: the answer
      // belongs there, whatever becomes of this turn or its worker.
      const { chosen } = this.db.prepare('SELECT chosen_session_id AS chosen FROM session_turns WHERE session_id=? AND n=?').get(id, n) as { chosen: string | null };
      if (chosen) this.setAgentSessionId(id, chosen);
    });
  }

  /** Cancels an idle session's open question, which stops the session. False when there is none, or it is not from `turn`. */
  cancelQuestion(id: string, turn?: number): boolean {
    return this.locked(() => {
      const session = this.get(id);
      if (!session?.question || session.status === 'working' || (turn !== undefined && turn !== session.turns)) return false;
      this.questions.cancel(id);
      this.queue.hold(id, 'stopped', null, { keep: true });
      const checkpoint = session.checkpoint && { ...session.checkpoint, status: 'stopped', next: nextStep('stopped') };
      this.db.prepare("UPDATE sessions SET status='stopped',reason=NULL,checkpoint=?,updated_at=? WHERE id=?").run(checkpoint ? JSON.stringify(checkpoint) : null, new Date().toISOString(), id);
      return true;
    });
  }

  /**
   * True while turn `n` is still the session's open turn with no worker yet:
   * nothing stopped it and no later turn took its place.
   */
  private ownsTurn(id: string, n: number, worker?: number): boolean {
    const session = this.get(id);
    const turn = this.db.prepare('SELECT ended_at FROM session_turns WHERE session_id=? AND n=?').get(id, n) as { ended_at: string | null } | undefined;
    // `worker` may already have recorded itself (see adopt).
    const unowned = session?.pid === undefined || (worker !== undefined && session.pid === worker);
    return Boolean(session && session.turns === n && session.status === 'working' && session.stopping !== n && unowned && turn && !turn.ended_at);
  }

  /**
   * Whether turn `n` still owns the session: nothing stopped it and no later
   * turn took its place. With `pid`, records it as that turn's worker.
   */
  claimTurn(id: string, n: number, pid?: number): boolean {
    return this.locked(() => {
      if (!this.ownsTurn(id, n, pid)) return false;
      if (pid !== undefined) this.db.prepare('UPDATE sessions SET pid=? WHERE id=?').run(pid, id);
      return true;
    });
  }

  /**
   * Takes back a turn opened by `openTurn` that never started, leaving the
   * session as `before`. Does nothing once the turn was stopped or a later
   * turn took over: that state belongs to someone else now. A message from
   * the queue goes back there, paused with `reason`, and a question it
   * answered is open again.
   */
  cancelTurn(before: Session, reason: string) {
    this.locked(() => {
      if (this.ownsTurn(before.id, before.turns + 1)) this.undoTurn(before, reason);
    });
  }

  /** Inside the lock: the turn after `before` never happened. */
  private undoTurn(before: Session, reason: string | null) {
    const n = before.turns + 1;
    this.db.prepare('DELETE FROM session_turns WHERE session_id=? AND n=?').run(before.id, n);
    this.db.prepare('DELETE FROM session_workers WHERE session_id=?').run(before.id);
    this.db.prepare('UPDATE sessions SET status=?,reason=?,pid=?,agent=?,model=?,agent_session_id=?,updated_at=? WHERE id=?')
      .run(before.status, before.reason ?? null, before.pid ?? null, before.agent, before.model ?? null, before.agentSessionId ?? before.withheldSessionId ?? null, before.updatedAt, before.id);
    this.questions.reopen(before.id, n);
    if (this.queue.starting(before.id, n)) {
      this.queue.putBack(before.id, n);
      this.queue.hold(before.id, 'not-started', reason);
    }
  }

  get(id: string): Session | undefined {
    const row = this.db.prepare(`SELECT s.*, (SELECT COUNT(*) FROM session_turns t WHERE t.session_id=s.id) AS turns FROM sessions s WHERE s.id=?`).get(id);
    return row ? { ...toSession(row), question: this.questions.open(id) } : undefined;
  }

  /** A session of this project, by its id or its name. */
  find(project: string, ref: string): Session | undefined {
    const [native, git] = spellings(project);
    const row = this.db.prepare('SELECT id FROM sessions WHERE project IN (?,?) AND (id=? OR name=?)').get(native, git, ref, ref) as { id: string } | undefined;
    return row ? this.get(row.id) : undefined;
  }

  /** Oldest first. Without a project, every project's sessions. */
  list(project?: string): Session[] {
    const rows = (project === undefined
      ? this.db.prepare('SELECT id FROM sessions ORDER BY rowid').all()
      : this.db.prepare('SELECT id FROM sessions WHERE project IN (?,?) ORDER BY rowid').all(...spellings(project))) as Array<{ id: string }>;
    return rows.map(row => this.get(row.id)!);
  }

  /** Every project's working sessions: the limit is for the whole computer. */
  working(): Session[] {
    return (this.db.prepare("SELECT id FROM sessions WHERE status='working' ORDER BY rowid").all() as Array<{ id: string }>).map(row => this.get(row.id)!);
  }

  nameTaken(project: string, name: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM sessions WHERE project IN (?,?) AND name=?').get(...spellings(project), name));
  }

  turns(id: string): Turn[] {
    return (this.db.prepare('SELECT * FROM session_turns WHERE session_id=? ORDER BY n').all(id) as any[]).map(row => ({
      n: row.n,
      request: row.request,
      startedAt: row.started_at,
      endedAt: row.ended_at ?? undefined,
      exitCode: row.ended_at ? row.exit_code : undefined,
      outcome: row.outcome ?? undefined,
      agent: row.agent ?? undefined,
    }));
  }

  workerPid(id: string): number | undefined {
    const row = this.db.prepare('SELECT pid FROM session_workers WHERE session_id=?').get(id) as { pid: number } | undefined;
    return row?.pid;
  }

  /**
   * Records the worker of the session's current turn. With `turn`, only while
   * that turn is still the open, latest one and nothing asked it to stop: a
   * launcher that finishes late, after a newer turn opened, must not record
   * its worker as the newer turn's. Returns whether it was recorded.
   */
  setPid(id: string, pid: number | undefined, turn?: number): boolean {
    if (turn === undefined) return Number(this.db.prepare("UPDATE sessions SET pid=? WHERE id=? AND status='working'").run(pid ?? null, id).changes) > 0;
    return this.locked(() => {
      const session = this.get(id);
      if (!session || session.status !== 'working' || session.turns !== turn || session.stopping === turn || !this.turnOpen(id, turn)) return false;
      this.db.prepare('UPDATE sessions SET pid=? WHERE id=?').run(pid ?? null, id);
      return true;
    });
  }

  /**
   * Called by a worker before it starts the agent: records it as turn `n`'s
   * worker unless one is recorded already. False when the turn has ended
   * meanwhile, for example released because its launcher died: the agent
   * must then not start.
   *
   * `launch` is the one the worker read the turn's request with. A worker
   * whose launcher died can outlive its turn: the message goes back, may be
   * edited, and starts again under the same number. That is another launch,
   * and the old worker must neither take it nor run the words it holds.
   */
  adopt(id: string, n: number, pid: number, launch: string | undefined): boolean {
    return this.locked(() => {
      if (!this.turnOpen(id, n) || this.get(id)?.launch !== launch) return false;
      this.queue.delivered(id, n);
      this.questions.delivered(id, n);
      this.db.prepare('UPDATE session_turns SET agent_started=0 WHERE session_id=? AND n=?').run(id, n);
      this.db.prepare("UPDATE sessions SET pid=? WHERE id=? AND pid IS NULL AND status='working'").run(pid, id);
      return true;
    });
  }

  /** Called right before turn `n`'s agent is started: from then on it may have read the request. */
  agentStarting(id: string, n: number) {
    this.db.prepare('UPDATE session_turns SET agent_started=1 WHERE session_id=? AND n=?').run(id, n);
  }

  private neverStarted(id: string, n: number): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM session_turns WHERE session_id=? AND n=? AND agent_started=0').get(id, n));
  }

  /** True when turn `n` took an answer over and is known not to have started its agent: ending it opens the question again. */
  answerUnread(id: string, n: number): boolean {
    return this.neverStarted(id, n) && this.questions.answeredBy(id, n);
  }

  /**
   * Releases turn `n` when the process that opened it, `launcher`, exited
   * before any worker was recorded. Under the lock, so a worker recording
   * itself and this release cannot both succeed.
   */
  releaseLaunch(id: string, n: number, launcher: number) {
    this.endTurn(id, n, 'needs you', "ACP stopped before it started this turn's background worker. Send a follow-up to try again", null, undefined, { launcher });
  }

  /** Keeps turn `n`'s result while its worker confirms the agent has exited. */
  holdResult(id: string, n: number, end: PendingResult) {
    this.db.prepare('UPDATE session_turns SET pending=? WHERE session_id=? AND n=? AND ended_at IS NULL').run(JSON.stringify(end), id, n);
  }

  /** The result kept for open turn `n`, if any. */
  pendingResult(id: string, n: number): PendingResult | undefined {
    const row = this.db.prepare('SELECT pending FROM session_turns WHERE session_id=? AND n=? AND ended_at IS NULL').get(id, n) as { pending: string | null } | undefined;
    return row?.pending ? JSON.parse(row.pending) : undefined;
  }

  setAgentSessionId(id: string, agentSessionId: string) {
    this.db.prepare('UPDATE sessions SET agent_session_id=?,placed_session_id=?,updated_at=? WHERE id=?').run(agentSessionId, agentSessionId, new Date().toISOString(), id);
  }

  /**
   * Keeps the conversation ID turn `n` is about to start with. It is only the
   * turn's: the session takes it once something shows the conversation exists.
   */
  chooseSessionId(id: string, n: number, agentSessionId: string) {
    this.db.prepare('UPDATE session_turns SET chosen_session_id=? WHERE session_id=? AND n=? AND ended_at IS NULL').run(agentSessionId, id, n);
  }

  /** Records that turn `n` is being stopped, so whoever ends it ends it as stopped. */
  requestStop(id: string, n: number) {
    // Only while turn n is still open, so a stop that was asked for an
    // earlier turn cannot overwrite a newer turn's marker.
    this.db.prepare(`UPDATE sessions SET stopping=? WHERE id=? AND status='working'
      AND EXISTS (SELECT 1 FROM session_turns WHERE session_id=? AND n=? AND ended_at IS NULL)`).run(n, id, id, n);
  }

  /** True while turn `n` has not ended. Only one turn is open at a time, so it is also the latest. */
  turnOpen(id: string, n: number): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM session_turns WHERE session_id=? AND n=? AND ended_at IS NULL').get(id, n));
  }

  /**
   * Ends the open turn (turn `n` only, when given) with `outcome`, and the
   * session's status with it. Nothing changes when that turn has already
   * ended: a worker from an earlier turn that finishes late, after a stop and
   * a follow-up, must not change the newer turn.
   */
  private endTurn(id: string, n: number | undefined, outcome: Exclude<SessionStatus, 'working'>, reason: string | null, exitCode: number | null, checkpoint?: SessionCheckpoint, expect: { pid?: number; launcher?: number } = {}, notStarted = false): TurnEnd | undefined {
    const now = new Date().toISOString();
    return this.locked(() => {
      // A stop asked for this turn decides how it ends, read here under the
      // lock: a stop recorded while the worker was finishing still counts.
      const current = this.db.prepare('SELECT stopping, pid, launcher, (SELECT COUNT(*) FROM session_turns WHERE session_id=?) AS turns FROM sessions WHERE id=?').get(id, id) as { stopping: number | null; turns: number; pid: number | null; launcher: number | null } | undefined;
      if (expect.pid !== undefined && current?.pid !== expect.pid) return undefined;
      // Released for its launcher only while no worker has recorded itself.
      if (expect.launcher !== undefined && (current?.pid !== null || current?.launcher !== expect.launcher)) return undefined;
      if (current && current.stopping !== null && Number(current.stopping) === (n ?? Number(current.turns))) {
        outcome = 'stopped';
        reason = null;
        if (checkpoint) checkpoint = { ...checkpoint, status: 'stopped', next: nextStep('stopped') };
      }
      const turn = n ?? Number(current?.turns);
      // No worker took this turn, so its message never reached the agent: it
      // goes back to the queue rather than being shown as a failed turn. One
      // the person stopped is cancelled: it stays in the thread, as any
      // stopped turn does, and Resume carries on with the ones after it.
      const before = outcome === 'stopped' ? undefined : this.queue.starting<Session>(id, turn) ?? this.questions.starting<Session>(id, turn);
      if (before && this.turnOpen(id, turn)) {
        this.undoTurn(before, reason);
        return undefined;
      }
      const ended = n === undefined
        ? this.db.prepare('UPDATE session_turns SET ended_at=?,exit_code=?,outcome=? WHERE session_id=? AND ended_at IS NULL').run(now, exitCode, outcome, id)
        : this.db.prepare('UPDATE session_turns SET ended_at=?,exit_code=?,outcome=? WHERE session_id=? AND n=? AND ended_at IS NULL').run(now, exitCode, outcome, id, n);
      if (Number(ended.changes) === 0) return undefined;
      this.queue.delivered(id, turn);
      this.questions.delivered(id, turn);
      if (notStarted || this.neverStarted(id, turn)) this.questions.unread(id, turn);
      if (outcome === 'stopped') this.questions.cancel(id);
      // In the same transaction as the outcome, so nothing can start the next
      // message in between.
      if (outcome !== 'done') this.queue.hold(id, outcome === 'stopped' ? 'stopped' : 'failed', reason);
      // Every turn leaves a checkpoint (ADR-0009). A turn ended by a stop or a
      // lost worker was not measured: say so rather than leave the previous
      // turn's checkpoint looking current.
      checkpoint ??= this.unmeasured(id, n ?? Number(current?.turns), outcome, reason ?? undefined, now);
      // The turn is recorded as done, which it is: only the session waits, and
      // the queue behind it needs no Resume once the answer is given.
      const waiting = this.questions.open(id) !== undefined;
      const asked = outcome === 'done' && waiting;
      const status = asked ? 'needs you' : outcome;
      if (asked) {
        reason = `${agentById(this.get(id)!.agent)?.name ?? 'The agent'} asked you a question`;
        if (checkpoint) checkpoint = { ...checkpoint, status, next: 'Answer its question, or stop it' };
      } else if (waiting && checkpoint) {
        // A follow-up, the usual next step, is refused while the question is open.
        checkpoint = { ...checkpoint, next: `${reason ?? 'The last turn did not finish'}. Then answer its question, or stop it` };
      }
      this.db.prepare('DELETE FROM session_workers WHERE session_id=?').run(id);
      this.db.prepare("UPDATE sessions SET status=?,reason=?,pid=NULL,updated_at=? WHERE id=? AND status='working'").run(status, reason, now, id);
      if (checkpoint) this.db.prepare('UPDATE sessions SET checkpoint=?,updated_at=? WHERE id=?').run(JSON.stringify(checkpoint), now, id);
      return { status: outcome, reason: reason ?? undefined, ...(asked ? { asked } : {}) };
    });
  }

  /** A checkpoint for a turn that ended without its worker measuring the worktree. */
  private unmeasured(id: string, n: number, status: Exclude<SessionStatus, 'working'>, reason: string | undefined, at: string): SessionCheckpoint | undefined {
    const session = this.get(id);
    const turns = this.turns(id);
    const turn = turns.find(candidate => candidate.n === n);
    if (!session || !turn) return undefined;
    return {
      session: id,
      name: session.name,
      agent: session.agent,
      model: session.model,
      agentSessionId: session.agentSessionId,
      turn: n,
      status,
      goal: turns[0]?.request ?? turn.request,
      lastRequest: turn.request,
      worktree: session.worktree,
      branch: session.branch,
      changed: [],
      commits: 0,
      gitInspection: { changed: false, commits: false },
      lastMessage: '',
      next: nextStep(status, reason),
      at,
    };
  }

  /**
   * Records how turn `n` ended, unless it has already ended (it was stopped).
   * Returns the outcome written, which a recorded stop may have changed.
   */
  finishTurn(id: string, n: number, end: PendingResult, expectedPid?: number): TurnEnd | undefined {
    return this.endTurn(id, n, end.status, end.reason ?? null, end.exitCode, end.checkpoint, { pid: expectedPid }, end.notStarted);
  }

  /** Marks a working session as needing the person, for example when its worker died. `n`: only if that turn is still open. */
  needsYou(id: string, reason: string, n?: number, expectedPid?: number) {
    this.endTurn(id, n, 'needs you', reason, null, undefined, { pid: expectedPid });
  }

  /** `n`: only if that turn is still open. */
  stop(id: string, n?: number, expectedPid?: number) {
    this.endTurn(id, n, 'stopped', null, null, undefined, { pid: expectedPid });
  }
}

const newLaunch = () => randomBytes(8).toString('hex');

function toSession(row: any): Session {
  // OpenCode keeps the folder a conversation began in, whatever later turns
  // are given. An older ACP began them in the project itself, so only one
  // recorded as begun in the worktree is resumed; the rest start again.
  const withheld = row.agent === 'opencode' && row.placed_session_id !== row.agent_session_id;
  return {
    id: row.id,
    name: row.name,
    project: row.project,
    agent: row.agent,
    model: row.model ?? undefined,
    mode: row.mode,
    files: JSON.parse(row.files),
    timeoutMinutes: row.timeout_minutes ?? undefined,
    worktree: row.worktree,
    branch: row.branch,
    base: row.base,
    agentSessionId: withheld ? undefined : row.agent_session_id ?? undefined,
    withheldSessionId: withheld ? row.agent_session_id ?? undefined : undefined,
    status: row.status,
    reason: row.reason ?? undefined,
    pid: row.pid ?? undefined,
    stopping: row.stopping ?? undefined,
    launcher: row.launcher ?? undefined,
    launch: row.launch ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    turns: Number(row.turns),
    checkpoint: row.checkpoint ? JSON.parse(row.checkpoint) : undefined,
  };
}

/**
 * A project's path as this version stores it, and as Git spells it. Sessions
 * saved before paths were stored in the system's own spelling hold Git's
 * (forward slashes on Windows), so both are looked up.
 */
function spellings(project: string): [string, string] {
  return [project, process.platform === 'win32' ? project.replace(/\\/g, '/') : project];
}
