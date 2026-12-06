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
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ReviewDecision } from './contracts.js';
import type { Expected } from './changes.js';

interface Row { verdict: string; revision: string; note: string | null; applied: string; at: string; state: string; result: string | null; before: string | null }

/** What settles an interrupted approval: each touched path before it and after it. */
export interface Recovery { result: Expected[]; before: Expected[] }

// Approvals this process is writing now, by data folder and thread. While
// one is marked, a review reports it as in progress and never settles the
// record underneath it, and follow-ups to that thread are refused.
const applying = new Set<string>();

/** Marks an approval as being written; call the returned function when it is done. */
export function markApplying(dataDir: string, sessionId: string): () => void {
  const key = `${dataDir}\0${sessionId}`;
  applying.add(key);
  return () => { applying.delete(key); };
}

export const isApplying = (dataDir: string, sessionId: string) => applying.has(`${dataDir}\0${sessionId}`);

export class DecisionStore {
  private db: DatabaseSync;

  constructor(dataDir: string) {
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

  /** Records an approval before its files are written. Refused if the thread already has a decision. */
  begin(sessionId: string, approval: { revision: string; note: string | null; applied: string[] } & Recovery) {
    this.db.prepare("INSERT INTO thread_decisions(session_id,verdict,revision,note,applied,at,state,result,before) VALUES(?,'approved',?,?,?,?,'applying',?,?)")
      .run(sessionId, approval.revision, approval.note, JSON.stringify(approval.applied), new Date().toISOString(), JSON.stringify(approval.result), JSON.stringify(approval.before));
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
