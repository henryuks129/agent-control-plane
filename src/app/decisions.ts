// The person's verdict on a thread's change, in ACP's SQLite file.
//
// One decision per thread: an approved change has been written to the
// project, and a rejected one is closed. Kept apart from the sessions table
// so the session worker, which writes there from another process, never
// sees a column it does not know.
//
// Approval writes files and then records itself, and those two cannot be
// one transaction. So an approval is recorded first as `applying`, with what
// each path it touches looked like before and must look like after; the
// files are written, and the row then becomes final. A row left `applying`
// (the process died in between) is settled from that record alone, so it
// does not need the thread's worktree: if the project holds the result the
// approval is finished, if it holds exactly the earlier state the row is
// dropped, and otherwise it waits for the person. It is never applied twice.

import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { processStarted, stillRunning } from '../process/identity.js';
import type { ReviewDecision } from './contracts.js';
import type { Expected } from './changes.js';

interface Row { verdict: string; revision: string; note: string | null; applied: string; at: string; state: string; result: string | null; before: string | null; owner: number | null; owner_started: string | null; writer: number | null; writer_started: string | null; generation: string | null }

/** What settles an interrupted approval: each touched path before it and after it. */
export interface Recovery { result: Expected[]; before: Expected[] }

// Approvals this process is writing now, by data folder and thread. While
// one is marked, a review reports it as in progress and never settles the
// record underneath it, and follow-ups to that thread are refused. Another
// acp ui on the same data folder sees the owner's process ID in the row
// instead (beingWritten).
const applying = new Set<string>();

/** Marks an approval as being written; call the returned function when it is done. */
// This process's own start, asked once.
let ownStarted: string | null | undefined;
const ownStart = () => ownStarted ??= processStarted(process.pid) ?? null;

export function markApplying(dataDir: string, sessionId: string): () => void {
  const key = `${dataDir}\0${sessionId}`;
  applying.add(key);
  return () => {
    applying.delete(key);
    if (!applying.size) for (const resolve of idle.splice(0)) resolve();
  };
}

const idle: Array<() => void> = [];

/**
 * Resolves once no approval is being written in this process. A stopping
 * server waits for it: Git writes the files in a child of its own, which
 * would outlive this process, so another server could settle the record
 * from the files as they were before Git finished.
 */
export function writesFinished(): Promise<void> {
  return applying.size ? new Promise(resolve => idle.push(resolve)) : Promise.resolve();
}

/** Ends an approval's write: `release` runs even when recording it fails, so follow-ups are not refused until a restart. */
export function settleWriter(record: () => void, release: () => void): void {
  try { record(); } finally { release(); }
}

export const isApplying = (dataDir: string, sessionId: string) => applying.has(`${dataDir}\0${sessionId}`);

export class DecisionStore {
  private db: DatabaseSync;

  constructor(private dataDir: string) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.db = new DatabaseSync(path.join(dataDir, 'acp.sqlite'));
    try {
      this.db.exec(`
        PRAGMA busy_timeout = 10000;
        CREATE TABLE IF NOT EXISTS thread_decisions (
          session_id TEXT PRIMARY KEY, verdict TEXT NOT NULL, revision TEXT NOT NULL, note TEXT, applied TEXT NOT NULL, at TEXT NOT NULL,
          state TEXT NOT NULL DEFAULT 'done'
        );
      `);
      const columns = this.db.prepare('PRAGMA table_info(thread_decisions)').all() as Array<{ name: string }>;
      const has = (name: string) => columns.some(column => column.name === name);
      if (!has('state')) this.db.exec("ALTER TABLE thread_decisions ADD COLUMN state TEXT NOT NULL DEFAULT 'done'");
      if (!has('result')) this.db.exec('ALTER TABLE thread_decisions ADD COLUMN result TEXT');
      if (!has('before')) this.db.exec('ALTER TABLE thread_decisions ADD COLUMN before TEXT');
      if (!has('owner')) this.db.exec('ALTER TABLE thread_decisions ADD COLUMN owner INTEGER');
      if (!has('generation')) this.db.exec('ALTER TABLE thread_decisions ADD COLUMN generation TEXT');
      // The process that writes the files (Git), and when each process started, so a reused number is not taken for it.
      if (!has('owner_started')) this.db.exec('ALTER TABLE thread_decisions ADD COLUMN owner_started TEXT');
      if (!has('writer')) this.db.exec('ALTER TABLE thread_decisions ADD COLUMN writer INTEGER');
      if (!has('writer_started')) this.db.exec('ALTER TABLE thread_decisions ADD COLUMN writer_started TEXT');
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close() { this.db.close(); }

  private row(sessionId: string): Row | undefined {
    return this.db.prepare('SELECT * FROM thread_decisions WHERE session_id=?').get(sessionId) as Row | undefined;
  }

  private static toDecision(row: Row): ReviewDecision {
    return { verdict: row.verdict as ReviewDecision['verdict'], revision: row.revision, note: row.note ?? null, applied: JSON.parse(row.applied), at: row.at };
  }

  /** The final decision, or null while undecided or while an approval is still being applied. */
  get(sessionId: string): ReviewDecision | null {
    const row = this.row(sessionId);
    return row && row.state === 'done' ? DecisionStore.toDecision(row) : null;
  }

  /** An approval recorded as started and not yet finished. */
  pending(sessionId: string): ReviewDecision | null {
    const row = this.row(sessionId);
    return row && row.state === 'applying' ? DecisionStore.toDecision(row) : null;
  }

  /**
   * Records a rejection only if the thread is still as it was reviewed: not
   * working, and with no turn after `turns`. Checked and written in one
   * transaction, under the lock openTurn admits a follow-up with, so a
   * rejection and a follow-up can never both go ahead. False when refused.
   */
  rejectIfIdle(sessionId: string, decision: ReviewDecision, turns: number): boolean {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare('SELECT s.status AS status, (SELECT COUNT(*) FROM session_turns t WHERE t.session_id = s.id) AS turns FROM sessions s WHERE s.id = ?').get(sessionId) as { status: string; turns: number } | undefined;
      if (!row || row.status === 'working' || Number(row.turns) !== turns) { this.db.exec('ROLLBACK'); return false; }
      // Any verdict already there, final or still applying, wins.
      if (this.db.prepare('SELECT 1 FROM thread_decisions WHERE session_id = ?').get(sessionId)) { this.db.exec('ROLLBACK'); return false; }
      this.save(sessionId, decision);
      this.db.exec('COMMIT');
      return true;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  /** Records a rejection, which writes nothing and so is final at once. */
  save(sessionId: string, decision: ReviewDecision) {
    this.db.prepare("INSERT INTO thread_decisions(session_id,verdict,revision,note,applied,at,state) VALUES(?,?,?,?,?,?,'done')")
      .run(sessionId, decision.verdict, decision.revision, decision.note, JSON.stringify(decision.applied), decision.at);
  }

  /** What an approval still applying recorded about the project, or null for a row made without it. */
  recovery(sessionId: string): Recovery | null {
    const row = this.row(sessionId);
    return row?.state === 'applying' && row.result && row.before ? { result: JSON.parse(row.result), before: JSON.parse(row.before) } : null;
  }

  /**
   * Whether a live process is writing this approval now, so it must not be
   * settled underneath it: this process when it has marked it, or another
   * process that recorded it and is still running.
   */
  beingWritten(sessionId: string): boolean {
    const row = this.row(sessionId);
    if (row?.state !== 'applying') return false;
    // Git writes in a child of the server and outlives it if the server is
    // killed: while it runs, the files may still change.
    if (row.writer !== null && row.writer !== undefined && row.writer_started && stillRunning(row.writer, row.writer_started)) return true;
    if (row.owner === null || row.owner === undefined) return false;
    if (row.owner === process.pid && (!row.owner_started || row.owner_started === ownStart())) return isApplying(this.dataDir, sessionId);
    if (row.owner_started) return stillRunning(row.owner, row.owner_started);
    try {
      process.kill(row.owner, 0);
      return true;
    } catch (error) {
      // EPERM: the process exists and belongs to someone else.
      return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
  }

  /**
   * Records the process that writes this approval's files, before it gets
   * anything to write. Refused when the row is no longer this writer's.
   */
  recordWriter(sessionId: string, generation: string, pid: number, started = processStarted(pid)) {
    // Unknown start: the writer cannot be told apart later, so it is not started.
    if (!started) throw new Error('Could not record the process writing the change');
    const changed = this.db.prepare("UPDATE thread_decisions SET writer=?, writer_started=? WHERE session_id=? AND state='applying' AND generation=?").run(pid, started, sessionId, generation);
    if (Number(changed.changes) !== 1) throw new Error('This approval is no longer the one being written');
  }

  /** Records an approval before its files are written, owned by this process. Refused if the thread already has a decision. */
  begin(sessionId: string, approval: { revision: string; note: string | null; applied: string[]; owner?: number; ownerStarted?: string } & Recovery): string {
    const generation = randomUUID();
    const owner = approval.owner ?? process.pid;
    const ownerStarted = approval.ownerStarted ?? (owner === process.pid ? ownStart() : processStarted(owner)) ?? null;
    this.db.prepare("INSERT INTO thread_decisions(session_id,verdict,revision,note,applied,at,state,result,before,owner,owner_started,generation) VALUES(?,'approved',?,?,?,?,'applying',?,?,?,?,?)")
      .run(sessionId, approval.revision, approval.note, JSON.stringify(approval.applied), new Date().toISOString(), JSON.stringify(approval.result), JSON.stringify(approval.before), owner, ownerStarted, generation);
    return generation;
  }

  /**
   * The writer has stopped trying, whatever it left. The row stays for
   * recovery, but no longer names a live writer: another acp ui on this data
   * folder may settle it while the process that wrote it is still running.
   */
  writerDone(sessionId: string, generation: string) {
    // Only the row this writer recorded: one that lost the race to record
    // itself must not clear the winner, which is still writing.
    this.db.prepare("UPDATE thread_decisions SET owner=NULL, writer=NULL WHERE session_id=? AND state='applying' AND generation=?").run(sessionId, generation);
  }

  pendingKey(sessionId: string): string | null { return this.row(sessionId)?.generation ?? null; }

  /** A stale recovery may never finalize or delete a newer approval of the same thread. */
  settle(sessionId: string, generation: string | null, action: 'finish' | 'drop'): boolean {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row=this.row(sessionId);
      if (!row || row.state !== 'applying' || row.generation !== generation || this.beingWritten(sessionId)) {
        this.db.exec('COMMIT'); return false;
      }
      if (action === 'finish') this.finish(sessionId); else this.drop(sessionId);
      this.db.exec('COMMIT'); return true;
    } catch(error) {this.db.exec('ROLLBACK');throw error;}
  }

  /** The files are written: the approval is final. */
  finish(sessionId: string): ReviewDecision {
    const changed = this.db.prepare("UPDATE thread_decisions SET state='done',at=? WHERE session_id=? AND state='applying'").run(new Date().toISOString(), sessionId);
    if (Number(changed.changes) !== 1) throw new Error(`There is no approval in progress for ${sessionId}`);
    return this.get(sessionId)!;
  }

  /** Nothing was written: the approval never happened. */
  drop(sessionId: string) {
    this.db.prepare("DELETE FROM thread_decisions WHERE session_id=? AND state='applying'").run(sessionId);
  }
}

export function withDecisions<T>(dataDir: string, work: (store: DecisionStore) => T): T {
  const store = new DecisionStore(dataDir);
  try {
    return work(store);
  } finally {
    store.close();
  }
}
