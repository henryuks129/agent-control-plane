// Sessions and their turns, in ACP's SQLite file (ADR-0009 §7).
//
// Opened here rather than through the shared `Store`: the command that starts
// a session, the worker running each turn and the server all write at the
// same time from separate processes, so every connection waits for a lock
// instead of failing, and the checks that must not race (the limit, a unique
// name, one turn at a time) run inside one write transaction.

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { AgentId, RunMode } from '../providers/registry.js';
import { nextStep, type SessionCheckpoint } from './checkpoint.js';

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
  status: SessionStatus;
  /** Why the session needs the person. */
  reason?: string;
  /** The background worker running the current turn. */
  pid?: number;
  createdAt: string;
  updatedAt: string;
  turns: number;
  checkpoint?: SessionCheckpoint;
}

export interface Turn {
  n: number;
  request: string;
  startedAt: string;
  endedAt?: string;
  exitCode?: number | null;
  outcome?: SessionStatus;
}

export type NewSession = Omit<Session, 'status' | 'reason' | 'pid' | 'createdAt' | 'updatedAt' | 'turns' | 'checkpoint'>;

export class SessionStore {
  private db: DatabaseSync;

  constructor(dataDir: string) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.db = new DatabaseSync(path.join(dataDir, 'acp.sqlite'));
    this.db.exec(`
      PRAGMA busy_timeout = 10000;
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
      throw new Error(`${busy.length} session${busy.length === 1 ? ' is' : 's are'} already working: ${busy.map(session => session.name).join(', ')}. `
        + 'Wait for one to finish, stop one with: acp stop <name>, or raise the limit with ACP_SESSION_LIMIT.');
    }
  }

  /** Records a new session and its first turn. Refused when the limit is reached or the name is taken. */
  create(session: NewSession, request: string, limit: number): Session {
    const now = new Date().toISOString();
    return this.locked(() => {
      this.checkRoom(limit);
      if (this.find(session.project, session.name)) throw new Error(`A session called "${session.name}" already exists in this project.`);
      this.db.prepare(`INSERT INTO sessions(id,name,project,agent,model,mode,files,timeout_minutes,worktree,branch,base,agent_session_id,status,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'working',?,?)`).run(
        session.id, session.name, session.project, session.agent, session.model ?? null, session.mode, JSON.stringify(session.files),
        session.timeoutMinutes ?? null, session.worktree, session.branch, session.base, session.agentSessionId ?? null, now, now);
      this.db.prepare('INSERT INTO session_turns(session_id,n,request,started_at) VALUES(?,1,?,?)').run(session.id, request, now);
      return this.get(session.id)!;
    });
  }

  /** Records a follow-up and marks the session working. */
  openTurn(id: string, request: string, limit: number): Session {
    const now = new Date().toISOString();
    return this.locked(() => {
      const session = this.get(id);
      if (!session) throw new Error(`No session "${id}".`);
      if (session.status === 'working') throw new Error(`${session.name} is still working. Follow it with: acp follow ${session.name}, or stop it with: acp stop ${session.name}`);
      this.checkRoom(limit, id);
      this.db.prepare('INSERT INTO session_turns(session_id,n,request,started_at) VALUES(?,?,?,?)').run(id, session.turns + 1, request, now);
      this.db.prepare("UPDATE sessions SET status='working',reason=NULL,pid=NULL,updated_at=? WHERE id=?").run(now, id);
      return this.get(id)!;
    });
  }

  get(id: string): Session | undefined {
    const row = this.db.prepare(`SELECT s.*, (SELECT COUNT(*) FROM session_turns t WHERE t.session_id=s.id) AS turns FROM sessions s WHERE s.id=?`).get(id);
    return row ? toSession(row) : undefined;
  }

  /** A session of this project, by its id or its name. */
  find(project: string, ref: string): Session | undefined {
    const row = this.db.prepare('SELECT id FROM sessions WHERE project=? AND (id=? OR name=?)').get(project, ref, ref) as { id: string } | undefined;
    return row ? this.get(row.id) : undefined;
  }

  /** Oldest first. Without a project, every project's sessions. */
  list(project?: string): Session[] {
    const rows = (project === undefined
      ? this.db.prepare('SELECT id FROM sessions ORDER BY rowid').all()
      : this.db.prepare('SELECT id FROM sessions WHERE project=? ORDER BY rowid').all(project)) as Array<{ id: string }>;
    return rows.map(row => this.get(row.id)!);
  }

  /** Every project's working sessions: the limit is for the whole computer. */
  working(): Session[] {
    return (this.db.prepare("SELECT id FROM sessions WHERE status='working' ORDER BY rowid").all() as Array<{ id: string }>).map(row => this.get(row.id)!);
  }

  nameTaken(project: string, name: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM sessions WHERE project=? AND name=?').get(project, name));
  }

  turns(id: string): Turn[] {
    return (this.db.prepare('SELECT * FROM session_turns WHERE session_id=? ORDER BY n').all(id) as any[]).map(row => ({
      n: row.n,
      request: row.request,
      startedAt: row.started_at,
      endedAt: row.ended_at ?? undefined,
      exitCode: row.ended_at ? row.exit_code : undefined,
      outcome: row.outcome ?? undefined,
    }));
  }

  setPid(id: string, pid: number | undefined) {
    this.db.prepare("UPDATE sessions SET pid=? WHERE id=? AND status='working'").run(pid ?? null, id);
  }

  setAgentSessionId(id: string, agentSessionId: string) {
    this.db.prepare('UPDATE sessions SET agent_session_id=?,updated_at=? WHERE id=?').run(agentSessionId, new Date().toISOString(), id);
  }

  /**
   * Records how a turn ended. The session's status changes only if it is
   * still working: a session the person stopped stays stopped even when its
   * agent finishes a moment later.
   */
  /**
   * Ends turn n. Returns the outcome the session now records, or undefined
   * when a newer turn owns the session and this outcome was not kept.
   */
  finishTurn(id: string, n: number, end: { exitCode: number | null; status: Exclude<SessionStatus, 'working'>; reason?: string; checkpoint: SessionCheckpoint }): Exclude<SessionStatus, 'working'> | undefined {
    const now = new Date().toISOString();
    return this.locked(() => {
      this.db.prepare('UPDATE session_turns SET ended_at=?,exit_code=?,outcome=? WHERE session_id=? AND n=? AND ended_at IS NULL').run(now, end.exitCode, end.status, id, n);
      // A stopped worker can finish after a follow-up has opened a newer
      // turn. The session then belongs to that turn: its status, worker and
      // checkpoint are left alone.
      const latest = (this.db.prepare('SELECT MAX(n) AS n FROM session_turns WHERE session_id=?').get(id) as { n: number | null }).n;
      if (latest !== n) return undefined;
      this.db.prepare("UPDATE sessions SET status=?,reason=?,pid=NULL,updated_at=? WHERE id=? AND status='working'").run(end.status, end.reason ?? null, now, id);
      // A stop that landed while the worker was finishing stands, and the
      // checkpoint must say so rather than the worker's own outcome.
      const stopped = this.get(id)?.status === 'stopped' && end.status !== 'stopped';
      const checkpoint = stopped ? { ...end.checkpoint, status: 'stopped' as const, next: nextStep('stopped') } : end.checkpoint;
      this.db.prepare('UPDATE sessions SET checkpoint=?,updated_at=? WHERE id=?').run(JSON.stringify(checkpoint), now, id);
      return checkpoint.status as Exclude<SessionStatus, 'working'>;
    });
  }

  /** Marks a working session as needing the person, for example when its worker died. */
  needsYou(id: string, reason: string, turn?: number): boolean {
    return this.locked(() => {
      const latest = this.turns(id).at(-1);
      if (!latest || latest.endedAt || (turn !== undefined && latest.n !== turn) || this.get(id)?.status !== 'working') return false;
      const now = new Date().toISOString();
      this.db.prepare("UPDATE sessions SET status='needs you',reason=?,pid=NULL,updated_at=? WHERE id=? AND status='working'").run(reason, now, id);
      this.db.prepare("UPDATE session_turns SET ended_at=?,outcome='needs you' WHERE session_id=? AND n=? AND ended_at IS NULL").run(now, id, latest.n);
      return true;
    });
  }

  stop(id: string) {
    const now = new Date().toISOString();
    this.db.prepare("UPDATE sessions SET status='stopped',reason=NULL,pid=NULL,updated_at=? WHERE id=?").run(now, id);
    this.db.prepare("UPDATE session_turns SET ended_at=?,outcome='stopped' WHERE session_id=? AND ended_at IS NULL").run(now, id);
  }
}

function toSession(row: any): Session {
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
    agentSessionId: row.agent_session_id ?? undefined,
    status: row.status,
    reason: row.reason ?? undefined,
    pid: row.pid ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    turns: Number(row.turns),
    checkpoint: row.checkpoint ? JSON.parse(row.checkpoint) : undefined,
  };
}
