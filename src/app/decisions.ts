// The person's verdict on a thread's change, in ACP's SQLite file.
//
// One decision per thread: an approved change has been written to the
// project, and a rejected one is closed. Kept apart from the sessions table
// so the session worker, which writes there from another process, never
// sees a column it does not know.

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ReviewDecision } from './contracts.js';

export class DecisionStore {
  private db: DatabaseSync;

  constructor(dataDir: string) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.db = new DatabaseSync(path.join(dataDir, 'acp.sqlite'));
    this.db.exec(`
      PRAGMA busy_timeout = 10000;
      CREATE TABLE IF NOT EXISTS thread_decisions (
        session_id TEXT PRIMARY KEY, verdict TEXT NOT NULL, revision TEXT NOT NULL, note TEXT, applied TEXT NOT NULL, at TEXT NOT NULL
      );
    `);
  }

  close() { this.db.close(); }

  get(sessionId: string): ReviewDecision | null {
    const row = this.db.prepare('SELECT * FROM thread_decisions WHERE session_id=?').get(sessionId) as Record<string, string> | undefined;
    if (!row) return null;
    return { verdict: row.verdict as ReviewDecision['verdict'], revision: row.revision, note: row.note ?? null, applied: JSON.parse(row.applied), at: row.at };
  }

  save(sessionId: string, decision: ReviewDecision) {
    this.db.prepare('INSERT INTO thread_decisions(session_id,verdict,revision,note,applied,at) VALUES(?,?,?,?,?,?)')
      .run(sessionId, decision.verdict, decision.revision, decision.note, JSON.stringify(decision.applied), decision.at);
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
