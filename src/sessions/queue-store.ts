// The messages waiting in each thread's queue, in ACP's SQLite file
// (ADR-0009 §9).
//
// A message is never copied out of the queue and then deleted: the
// transaction that opens its turn also marks it `starting` (SessionStore.openTurn),
// and it leaves the queue only when that turn's worker takes the turn over,
// which is before the agent starts (SessionStore.adopt). A turn that ends
// without that never reached the agent, so its message goes back to its place.

import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { MessageContext, QueuePause, TurnContext } from '../app/contracts.js';
import type { AgentId } from '../providers/registry.js';
import { shorten } from './checkpoint.js';

/** Which version of which message a turn is being opened for. */
export interface QueuedRef { id: string; revision: number }

export interface NewQueued {
  text: string;
  agent: AgentId;
  model?: string;
  /** What + added, by id and name, as it was sent. Checked again when the message starts. */
  context?: MessageContext;
  /** The same, as the page shows it. */
  shown?: TurnContext;
}

export interface QueuedRow extends NewQueued, QueuedRef {
  sessionId: string;
  addedAt: string;
  /** When the person last said it may start: when they added it, or resumed the queue. */
  touchedAt: string;
}

/** Refused for now, and nothing is wrong: the message stays where it is. */
export class NotNow extends Error {}
/** The limit is reached. */
export class NoRoom extends NotNow {}
/** The message was edited, moved, removed or started meanwhile. */
export class QueueChanged extends NotNow {}

/** Written when the message goes back to wait: it can be edited after that, and what may have run is what it says now. */
const mayHaveRun = (turn: number, text: string) => `An older acp ended turn ${turn}, which was for "${shorten(text.split('\n')[0], 60)}". Check whether it ran before you resume`;

/**
 * Adds the column that keeps a warning with its message. Before it, the
 * warning was only the pause's reason, where a newer reason would erase it.
 * Run inside the lock, once per file.
 */
export function keepWarnings(db: DatabaseSync) {
  db.exec('ALTER TABLE session_queue ADD COLUMN may_have_run TEXT');
  const pauses = db.prepare("SELECT session_id AS id, detail FROM session_queue_pauses WHERE why='not-started' AND detail LIKE 'An older acp ended turn %'").all() as Array<{ id: string; detail: string }>;
  for (const { id, detail } of pauses) {
    const turn = Number(/^An older acp ended turn (\d+)/.exec(detail)?.[1]);
    const sent = (db.prepare('SELECT request FROM session_turns WHERE session_id=? AND n=?').get(id, turn) as { request: string } | undefined)?.request;
    const waiting = db.prepare("SELECT id, text FROM session_queue WHERE session_id=? AND state='waiting' ORDER BY position").all(id) as Array<{ id: string; text: string }>;
    // It was the first message when the warning was written, and may have been
    // moved since. What was sent begins with its text, and what + added
    // follows; another message can begin the same, so the longest one is it.
    const message = waiting.filter(({ text }) => sent?.startsWith(text)).sort((a, b) => b.text.length - a.text.length)[0] ?? waiting[0];
    if (!message) continue;
    const warning = mayHaveRun(turn, sent ?? message.text);
    db.prepare('UPDATE session_queue SET may_have_run=? WHERE id=?').run(warning, message.id);
    db.prepare('UPDATE session_queue_pauses SET detail=? WHERE session_id=?').run(warning, id);
  }
}

export class SessionQueue {
  /** `locked` runs its work holding the write lock; methods that say so must already be inside it. */
  constructor(private db: DatabaseSync, private locked: <T>(work: () => T) => T) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS session_queue (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, position INTEGER NOT NULL, state TEXT NOT NULL, revision INTEGER NOT NULL,
        text TEXT NOT NULL, agent TEXT NOT NULL, model TEXT, context TEXT, shown TEXT,
        turn INTEGER, before TEXT, added_at TEXT NOT NULL, touched_at TEXT NOT NULL, may_have_run TEXT
      );
      CREATE TABLE IF NOT EXISTS session_queue_pauses (
        session_id TEXT PRIMARY KEY, why TEXT NOT NULL, detail TEXT
      );
      CREATE TABLE IF NOT EXISTS session_queue_versions (session_id TEXT PRIMARY KEY, version INTEGER NOT NULL);
    `);
    // Counted by the database, so no way of changing a queue can forget to.
    for (const [table, event, row] of [['session_queue', 'INSERT', 'NEW'], ['session_queue', 'UPDATE', 'NEW'], ['session_queue', 'DELETE', 'OLD'], ['session_queue_pauses', 'INSERT', 'NEW'], ['session_queue_pauses', 'DELETE', 'OLD']]) {
      db.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_${event.toLowerCase()} AFTER ${event} ON ${table} BEGIN
        INSERT INTO session_queue_versions VALUES(${row}.session_id,1) ON CONFLICT(session_id) DO UPDATE SET version=version+1; END`);
    }
  }

  /** Goes up with every change to the session's queue. */
  version(sessionId: string): number {
    return (this.db.prepare('SELECT version FROM session_queue_versions WHERE session_id=?').get(sessionId) as { version: number } | undefined)?.version ?? 0;
  }

  /** In the order they will start. A message whose turn is open is not waiting any more. */
  waiting(sessionId: string): QueuedRow[] {
    return (this.db.prepare("SELECT * FROM session_queue WHERE session_id=? AND state='waiting' ORDER BY position").all(sessionId) as any[]).map(toRow);
  }

  /**
   * With every warning that a waiting message may have run already. That is
   * kept with the message, not the pause: a newer reason for the pause must
   * not hide it, and it goes when the message does. The pause repeats it (see
   * hold), except one written by an acp that did not know to.
   */
  paused(sessionId: string): QueuePause | null {
    const row = this.db.prepare('SELECT why, detail FROM session_queue_pauses WHERE session_id=?').get(sessionId) as { why: QueuePause['why']; detail: string | null } | undefined;
    if (!row) return null;
    return { why: row.why, detail: this.withWarnings(sessionId, row.detail) };
  }

  private withWarnings(sessionId: string, detail: string | null): string | null {
    const warnings = (this.db.prepare("SELECT may_have_run AS warning FROM session_queue WHERE session_id=? AND state='waiting' AND may_have_run IS NOT NULL ORDER BY position").all(sessionId) as Array<{ warning: string }>)
      .map(({ warning }) => warning).filter(warning => !detail?.includes(warning));
    return [detail, ...warnings].filter(Boolean).join('. ') || null;
  }

  /** The message that starts next, or undefined when none waits or the queue is paused. */
  next(sessionId: string): QueuedRow | undefined {
    return this.paused(sessionId) ? undefined : this.waiting(sessionId)[0];
  }

  /** Every session with a message that may start. */
  ready(): string[] {
    return (this.db.prepare(`SELECT DISTINCT session_id AS id FROM session_queue
      WHERE state='waiting' AND session_id NOT IN (SELECT session_id FROM session_queue_pauses)`).all() as Array<{ id: string }>).map(row => row.id);
  }

  /** Inside the lock. */
  add(sessionId: string, message: NewQueued): void {
    const now = new Date().toISOString();
    this.db.prepare(`INSERT INTO session_queue(id,session_id,position,state,revision,text,agent,model,context,shown,added_at,touched_at)
      VALUES(?,?,(SELECT COALESCE(MAX(position),0)+1 FROM session_queue WHERE session_id=?),'waiting',1,?,?,?,?,?,?,?)`)
      .run(`q-${randomBytes(8).toString('hex')}`, sessionId, sessionId, message.text, message.agent, message.model ?? null,
        message.context ? JSON.stringify(message.context) : null, message.shown ? JSON.stringify(message.shown) : null, now, now);
  }

  edit(sessionId: string, ref: QueuedRef, text: string) {
    this.locked(() => {
      const row = this.find(sessionId, ref.id);
      if (row.revision !== ref.revision) throw new QueueChanged('This message has changed since you opened it. Look at it again');
      this.db.prepare('UPDATE session_queue SET text=?,revision=revision+1 WHERE id=?').run(text, ref.id);
    });
  }

  remove(sessionId: string, id: string) {
    this.locked(() => {
      this.find(sessionId, id);
      const { warning } = this.db.prepare('SELECT may_have_run AS warning FROM session_queue WHERE id=?').get(id) as { warning: string | null };
      const pause = this.db.prepare('SELECT detail FROM session_queue_pauses WHERE session_id=?').get(sessionId) as { detail: string | null } | undefined;
      if (warning && pause?.detail?.includes(warning)) {
        const rest = pause.detail.split(warning).map(part => part.replace(/^\. |\. $/g, '')).filter(Boolean).join('. ');
        this.db.prepare('UPDATE session_queue_pauses SET detail=? WHERE session_id=?').run(rest || null, sessionId);
      }
      this.db.prepare('DELETE FROM session_queue WHERE id=?').run(id);
      this.dropEmptyPause(sessionId);
    });
  }

  /** One place up or down among the waiting messages. Already at that end: nothing changes. */
  move(sessionId: string, id: string, direction: 'up' | 'down') {
    this.locked(() => {
      this.find(sessionId, id);
      const ids = this.waiting(sessionId).map(row => row.id);
      const from = ids.indexOf(id);
      const to = from + (direction === 'up' ? -1 : 1);
      if (to < 0 || to >= ids.length) return;
      const place = (which: string) => (this.db.prepare('SELECT position FROM session_queue WHERE id=?').get(which) as { position: number }).position;
      const [mine, theirs] = [place(id), place(ids[to])];
      const set = this.db.prepare('UPDATE session_queue SET position=? WHERE id=?');
      set.run(theirs, id);
      set.run(mine, ids[to]);
    });
  }

  /**
   * Pauses a queue that holds messages. An empty queue has nothing to hold
   * back, so it is left alone. `keep`: an earlier pause keeps its reason.
   */
  pause(sessionId: string, why: QueuePause['why'], detail: string | null = null, options: { keep?: boolean } = {}) {
    this.locked(() => this.hold(sessionId, why, detail, options));
  }

  /**
   * `pause`, already inside the lock. The reason is written with the warnings
   * of the messages it holds: an acp from before those were kept with their
   * messages can resume this queue, and the reason is all it shows.
   */
  hold(sessionId: string, why: QueuePause['why'], detail: string | null = null, options: { keep?: boolean } = {}) {
    if (this.waiting(sessionId).length === 0) return;
    this.db.prepare(`INSERT OR ${options.keep ? 'IGNORE' : 'REPLACE'} INTO session_queue_pauses(session_id,why,detail) VALUES(?,?,?)`).run(sessionId, why, this.withWarnings(sessionId, detail));
  }

  /**
   * The sessions whose queue may go on although a message in it was last
   * agreed to before `time`. Only the messages count: a turn that ran since
   * says nothing about work that was waiting already.
   */
  agreedBefore(time: string): string[] {
    return (this.db.prepare(`SELECT DISTINCT session_id AS id FROM session_queue
      WHERE state='waiting' AND touched_at<? AND session_id NOT IN (SELECT session_id FROM session_queue_pauses)`).all(time) as Array<{ id: string }>).map(row => row.id);
  }

  /**
   * Messages marked as starting for a turn that has ended. ACP before the
   * queue existed ends a turn without knowing that a message belongs to it.
   */
  stranded(): Array<{ sessionId: string; turn: number; outcome: string | null }> {
    return this.db.prepare(`SELECT q.session_id AS sessionId, q.turn, t.outcome FROM session_queue q
      LEFT JOIN session_turns t ON t.session_id=q.session_id AND t.n=q.turn
      WHERE q.state='starting' AND (t.n IS NULL OR t.ended_at IS NOT NULL)`).all() as Array<{ sessionId: string; turn: number; outcome: string | null }>;
  }

  /**
   * The sessions whose queue may go on although a turn was stopped, or needed
   * the person, after a message in it was last agreed to; with the latest such
   * outcome. This acp pauses the queue in the transaction that ends the turn,
   * so only one from before the queue existed leaves this behind. A turn that
   * went well since does not take the stop back.
   */
  unheld(): Array<{ sessionId: string; outcome: string }> {
    return this.db.prepare(`SELECT t.session_id AS sessionId, t.outcome FROM session_turns t
      WHERE t.session_id IN (SELECT session_id FROM session_queue WHERE state='waiting')
        AND t.session_id NOT IN (SELECT session_id FROM session_queue_pauses)
        AND t.n=(SELECT MAX(n) FROM session_turns WHERE session_id=t.session_id AND outcome IN ('stopped','needs you'))
        AND t.ended_at>(SELECT MIN(touched_at) FROM session_queue WHERE session_id=t.session_id AND state='waiting')`).all() as Array<{ sessionId: string; outcome: string }>;
  }

  resume(sessionId: string) {
    this.locked(() => {
      this.db.prepare('DELETE FROM session_queue_pauses WHERE session_id=?').run(sessionId);
      // The person has seen the queue now, which is what a restart of the computer asks for.
      this.db.prepare("UPDATE session_queue SET touched_at=?,may_have_run=NULL WHERE session_id=? AND state='waiting'").run(new Date().toISOString(), sessionId);
    });
  }

  /** Inside the lock: marks the first message as being started by `turn`. `before`: the session as it was. */
  take(sessionId: string, ref: QueuedRef, turn: number, before: unknown) {
    const head = this.next(sessionId);
    if (!head || head.id !== ref.id || head.revision !== ref.revision) throw new QueueChanged('The queue changed before this message started');
    this.db.prepare("UPDATE session_queue SET state='starting',turn=?,before=? WHERE id=?").run(turn, JSON.stringify(before), ref.id);
  }

  /** Inside the lock: the session as it was before `turn` opened, when that turn's message has not reached a worker. */
  starting<T>(sessionId: string, turn: number): T | undefined {
    const row = this.db.prepare("SELECT before FROM session_queue WHERE session_id=? AND state='starting' AND turn=?").get(sessionId, turn) as { before: string } | undefined;
    return row && JSON.parse(row.before) as T;
  }

  /** Inside the lock: the message of a turn that never reached the agent goes back to its place, first. */
  putBack(sessionId: string, turn: number) {
    this.db.prepare("UPDATE session_queue SET state='waiting',turn=NULL,before=NULL WHERE session_id=? AND state='starting' AND turn=?").run(sessionId, turn);
  }

  /** `putBack`, for a turn an older ACP ended: whether the agent got the message is not known. */
  putBackUnsure(sessionId: string, turn: number) {
    const row = this.db.prepare("SELECT id, text FROM session_queue WHERE session_id=? AND state='starting' AND turn=?").get(sessionId, turn) as { id: string; text: string } | undefined;
    if (!row) return;
    this.db.prepare('UPDATE session_queue SET may_have_run=? WHERE id=?').run(mayHaveRun(turn, row.text), row.id);
    this.putBack(sessionId, turn);
  }

  /** Inside the lock: the turn owns its message now. */
  delivered(sessionId: string, turn: number) {
    this.db.prepare("DELETE FROM session_queue WHERE session_id=? AND state='starting' AND turn=?").run(sessionId, turn);
  }

  private find(sessionId: string, id: string): QueuedRow {
    const row = this.waiting(sessionId).find(candidate => candidate.id === id);
    if (!row) throw new QueueChanged('This message is no longer waiting: it was started or removed');
    return row;
  }

  /** A pause belongs to the messages it holds: the next message queued must not find an old one. */
  private dropEmptyPause(sessionId: string) {
    if (this.waiting(sessionId).length === 0) this.db.prepare('DELETE FROM session_queue_pauses WHERE session_id=?').run(sessionId);
  }
}

function toRow(row: any): QueuedRow {
  return {
    id: row.id,
    sessionId: row.session_id,
    revision: Number(row.revision),
    text: row.text,
    agent: row.agent,
    model: row.model ?? undefined,
    context: row.context ? JSON.parse(row.context) : undefined,
    shown: row.shown ? JSON.parse(row.shown) : undefined,
    addedAt: row.added_at,
    touchedAt: row.touched_at,
  };
}
