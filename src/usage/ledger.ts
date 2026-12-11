// Usage snapshots reported by the agents, kept in ACP's SQLite file.
//
// Its own small class instead of more methods on `Store`: `Store` starts the
// whole task engine's schema, and `acp usage` and the status-line command run
// often and should open only what they read. The tables live in the same
// `acp.sqlite`, so there is still one database to back up.

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import type { UsageReading } from './readings.js';

// History is kept so a planner can see how fast a window fills. A month is
// more than the longest window any agent reports (a week).
const KEEP_DAYS = 30;
// A writer runs from `acp usage` or an explicit refresh, so it can afford to wait.
const BUSY_TIMEOUT_MS = 5000;

// A report or a routing check runs on the UI server's only thread, so a
// reader gives up on a held lock quickly; a writer can afford to wait.
const READ_BUSY_TIMEOUT_MS = 0;

/** node:sqlite takes a URL as the path from Node 22.15.0 and 23.10.0; before that, only a string. */
export function urlPathSupported(version: string = process.versions.node): boolean {
  const [major, minor] = version.split('.').map(Number);
  return major > 23 || (major === 23 && minor >= 10) || (major === 22 && minor >= 15);
}

/** Opens without SQLITE_OPEN_CREATE while retaining hot-journal recovery. */
export function openExisting(file: string, urlPath: boolean = urlPathSupported()): DatabaseSync {
  if (!urlPath) throw new Error('Usage lookup requires Node 22.15+ or 23.10+ for non-creating SQLite opens');
  const existing = pathToFileURL(path.resolve(file));
  existing.searchParams.set('mode', 'rw');
  return new DatabaseSync(existing);
}

export class UsageLedger {
  // Undefined for a reader when there is nothing stored yet.
  private db: DatabaseSync | undefined;
  private hasTable = false;
  private reader: boolean;

  // The clock is passed in so retention follows the same time as the
  // readings: the caller's `now`, not whatever day the code happens to run.
  // A reader (`mode: 'read'`) opens the file read-only and never creates the
  // file, the table or its index: reads must not write.
  constructor(dataDir: string, private now: () => Date = () => new Date(), options: { mode?: 'read' | 'write'; lookup?: boolean; lockWaitMs?: number } = {}) {
    const file = path.join(dataDir, 'acp.sqlite');
    this.reader = options.mode === 'read' || options.lookup === true;
    if (this.reader) {
      const open = (db: DatabaseSync | undefined) => {
        try {
          // `readOnly` is ignored before Node 22.12, which package.json still
          // allows; query_only makes SQLite refuse writes on every version.
          db?.exec(`PRAGMA query_only = ON; PRAGMA busy_timeout = ${READ_BUSY_TIMEOUT_MS}`);
          this.hasTable = Boolean(db?.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_usage'").get());
        } catch (error) {
          // A constructor that throws hands the caller nothing to close, so a
          // failed setup (a lock taken between attempts, say) closes its own
          // handle rather than leave it on the shared database.
          db?.close();
          throw error;
        }
        this.db = db;
      };
      if (options.lookup) { open(openExisting(file)); return; }
      const readOnly = fs.existsSync(file) ? new DatabaseSync(file, { readOnly: true }) : undefined;
      try {
        open(readOnly);
      } catch (error) {
        // `open` has already closed the read-only handle.
        // A writer that died mid-write leaves a hot journal, which a read-only
        // connection cannot roll back (SQLITE_READONLY_ROLLBACK). The
        // non-creating open can: SQLite restores the last committed state,
        // and query_only still refuses any change of our own.
        if (!/readonly/i.test(String((error as Error).message)) || !urlPathSupported()) throw error;
        open(openExisting(file));
      }
      return;
    }
    fs.mkdirSync(dataDir, { recursive: true });
    this.db = new DatabaseSync(file);
    // Store and the status-line command open the same file; wait for their
    // lock rather than fail with SQLITE_BUSY. A caller on the UI server's
    // request thread passes a shorter wait.
    this.db.exec(`PRAGMA busy_timeout = ${options.lockWaitMs ?? BUSY_TIMEOUT_MS}`);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS agent_usage (id INTEGER PRIMARY KEY AUTOINCREMENT,agent_id TEXT NOT NULL,window_name TEXT NOT NULL,window_minutes INTEGER NOT NULL,used REAL NOT NULL,limit_value REAL,unit TEXT NOT NULL,resets_at TEXT,source TEXT NOT NULL,origin TEXT NOT NULL,plan TEXT,checked_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_agent_usage ON agent_usage(agent_id,window_name,checked_at DESC);
    `);
    this.hasTable = true;
    // No prune here: only `save` writes. Reads skip old rows anyway.
  }

  private writable(): DatabaseSync {
    if (this.reader || !this.db) throw new Error('This usage ledger was opened for reading');
    return this.db;
  }

  private cutoff(): string { return new Date(this.now().getTime() - KEEP_DAYS * 86_400_000).toISOString(); }

  /** Drops readings past the kept month. Reads also skip them, so a store nobody writes to never serves them. */
  prune(): void { this.writable().prepare('DELETE FROM agent_usage WHERE checked_at < ?').run(this.cutoff()); }

  close(): void { this.db?.close(); }

  /**
   * Stores each reading once. The same observation (agent, window, source and
   * time) can come back many times, for example the Codex log fallback
   * returning the same line on every refresh, and is kept only the first time.
   * A check rather than a unique index, so a store that already holds
   * duplicates still opens.
   */
  save(readings: UsageReading[]): void {
    const insert = this.writable().prepare(`INSERT INTO agent_usage(agent_id,window_name,window_minutes,used,limit_value,unit,resets_at,source,origin,plan,checked_at)
      SELECT ?,?,?,?,?,?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM agent_usage WHERE agent_id=? AND window_name=? AND origin=? AND checked_at=?)`);
    for (const r of readings) insert.run(r.agentId, r.window, r.windowMinutes, r.used, r.limit, r.unit, r.resetsAt ?? null, r.source, r.from, r.plan ?? null, r.checkedAt, r.agentId, r.window, r.from, r.checkedAt);
    this.prune();
  }

  /** The newest reading of each window for one agent, shortest window first. */
  latest(agentId: string): UsageReading[] {
    if (!this.db || !this.hasTable) return [];
    const rows = this.db.prepare(`
      SELECT * FROM agent_usage u WHERE agent_id=? AND checked_at>=? AND id=(
        SELECT id FROM agent_usage WHERE agent_id=u.agent_id AND window_name=u.window_name ORDER BY checked_at DESC, id DESC LIMIT 1)
      ORDER BY window_minutes`).all(agentId, this.cutoff());
    return rows.map(row => this.reading(row as Record<string, unknown>));
  }

  /** Every kept reading of one window, newest first. */
  history(agentId: string, window: string): UsageReading[] {
    if (!this.db || !this.hasTable) return [];
    return this.db.prepare('SELECT * FROM agent_usage WHERE agent_id=? AND window_name=? AND checked_at>=? ORDER BY checked_at DESC, id DESC').all(agentId, window, this.cutoff()).map(row => this.reading(row as Record<string, unknown>));
  }

  private reading(row: Record<string, unknown>): UsageReading {
    const reading: UsageReading = {
      agentId: String(row.agent_id),
      window: String(row.window_name),
      windowMinutes: Number(row.window_minutes),
      used: Number(row.used),
      limit: Number(row.limit_value),
      unit: row.unit as UsageReading['unit'],
      source: row.source as UsageReading['source'],
      from: String(row.origin),
      checkedAt: String(row.checked_at),
    };
    if (row.resets_at !== null) reading.resetsAt = String(row.resets_at);
    if (row.plan !== null) reading.plan = String(row.plan);
    return reading;
  }
}
