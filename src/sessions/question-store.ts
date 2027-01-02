// What an agent asked the person, in ACP's SQLite file (ADR-0009 §10).
//
// A thread has at most one open record. Like a queued message, one being
// answered is only marked so by the transaction that opens the answer's turn,
// and settled when that turn's worker takes it over: a turn that never reached
// the agent leaves the question open again, also when the worker finds no agent
// to start.

import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export interface Question { question: string; choices: string[] }

export interface OpenQuestion {
  id: string;
  questions: Question[];
  askedAt: string;
}

/** Enough for one decision each; more is a form, which an agent should not send. */
export const MAX_QUESTIONS = 8;

/** Every method but `open` must be called holding the write lock. */
export class SessionQuestions {
  constructor(private db: DatabaseSync) {
    // `kind` leaves room for other things an agent may wait for, such as a permission.
    db.exec(`CREATE TABLE IF NOT EXISTS session_questions (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, turn INTEGER NOT NULL, kind TEXT NOT NULL, state TEXT NOT NULL,
      questions TEXT NOT NULL, asked_at TEXT NOT NULL, answer_turn INTEGER, before TEXT
    )`);
  }

  open(sessionId: string): OpenQuestion | undefined {
    const row = this.db.prepare("SELECT id, questions, asked_at FROM session_questions WHERE session_id=? AND kind='question' AND state='open'").get(sessionId) as { id: string; questions: string; asked_at: string } | undefined;
    return row && { id: row.id, questions: JSON.parse(row.questions), askedAt: row.asked_at };
  }

  /** A second call in the same turn adds to the first: the person answers them together. */
  add(sessionId: string, turn: number, questions: Question[]) {
    const open = this.open(sessionId);
    const all = [...(open?.questions ?? []), ...questions];
    if (all.length > MAX_QUESTIONS) throw new Error(`Ask at most ${MAX_QUESTIONS} questions in one turn.`);
    if (open) this.db.prepare('UPDATE session_questions SET questions=? WHERE id=?').run(JSON.stringify(all), open.id);
    else this.db.prepare("INSERT INTO session_questions(id,session_id,turn,kind,state,questions,asked_at) VALUES(?,?,?,'question','open',?,?)")
      .run(`ask-${randomBytes(8).toString('hex')}`, sessionId, turn, JSON.stringify(all), new Date().toISOString());
  }

  /** `before`: the session as it was, to go back to if `turn` never starts. */
  take(id: string, turn: number, before: unknown) {
    this.db.prepare("UPDATE session_questions SET state='answering',answer_turn=?,before=? WHERE id=?").run(turn, JSON.stringify(before), id);
  }

  /** The session as it was before `turn` opened, when that turn's answer has not reached a worker. */
  starting<T>(sessionId: string, turn: number): T | undefined {
    const row = this.db.prepare("SELECT before FROM session_questions WHERE session_id=? AND state='answering' AND answer_turn=?").get(sessionId, turn) as { before: string } | undefined;
    return row && JSON.parse(row.before) as T;
  }

  reopen(sessionId: string, turn: number) {
    this.db.prepare("UPDATE session_questions SET state='open',answer_turn=NULL,before=NULL WHERE session_id=? AND state='answering' AND answer_turn=?").run(sessionId, turn);
  }

  answeredBy(sessionId: string, turn: number): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM session_questions WHERE session_id=? AND state='answered' AND answer_turn=?").get(sessionId, turn));
  }

  /** `turn` took the answer over, but its agent was never started, so nothing has read it. */
  unread(sessionId: string, turn: number) {
    this.db.prepare("UPDATE session_questions SET state='open',answer_turn=NULL WHERE session_id=? AND state='answered' AND answer_turn=?").run(sessionId, turn);
  }

  /** The turn owns its answer now. */
  delivered(sessionId: string, turn: number) {
    this.db.prepare("UPDATE session_questions SET state='answered',before=NULL WHERE session_id=? AND state='answering' AND answer_turn=?").run(sessionId, turn);
  }

  cancel(sessionId: string) {
    this.db.prepare("UPDATE session_questions SET state='cancelled' WHERE session_id=? AND state='open'").run(sessionId);
  }
}
