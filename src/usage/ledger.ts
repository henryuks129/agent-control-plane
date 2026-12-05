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

/** node:sqlite takes a URL as the path from Node 22.15.0 and 23.10.0; before that, only a string. */
export function urlPathSupported(version: string = process.versions.node): boolean {
  const [major, minor] = version.split('.').map(Number);
  return major > 23 || (major === 23 && minor >= 10) || (major === 22 && minor >= 15);
}

/**
 * Opens an existing store read-write without ever creating it.
 *
 * Where a URL path is accepted, SQLite's `mode=rw` does this in one step, so
 * a file removed just before the open is not made again. Older Node 22
 * releases (the project supports 22.5 and later) take only a string path, so
 * there the file is checked and then opened: a file removed between the two
 * is created again, empty. Still reading the store matters more there than
 * that narrow window, because an unread store makes every plan look unknown.
 */
export function openExisting(file: string, urlPath: boolean = urlPathSupported()): DatabaseSync {
  if (urlPath) {
    const existing = pathToFileURL(path.resolve(file));
    existing.searchParams.set('mode', 'rw');
    return new DatabaseSync(existing);
  }
  if (!fs.existsSync(file)) throw new Error(`No usage store at ${file}`);
  return new DatabaseSync(file);
}

export class UsageLedger {
  private db: DatabaseSync;

  // The clock is passed in so retention follows the same time as the
  // readings: the caller's `now`, not whatever day the code happens to run.
  //
  // `lookup` is for reads that must leave the store as they found it, such
  // as routing before every run and `acp run --why`: no folder, file or table
  // is created and nothing is pruned. It throws when there is no store yet;
  // readings past the kept month are still left out by `latest`.
  // The file is opened read-write but never created (see `openExisting`).
  // SQLite's read-only flag is not used: a write that was cut off leaves a
  // journal that only a writable connection can roll back, and a read-only
  // one would fail and make every plan look unknown.
  constructor(dataDir: string, private now: () => Date = () => new Date(), options: { lookup?: boolean } = {}) {
    const file = path.join(dataDir, 'acp.sqlite');
    if (options.lookup) {
      this.db = openExisting(file);
      return;
    }
    fs.mkdirSync(dataDir, { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS agent_usage (id INTEGER PRIMARY KEY AUTOINCREMENT,agent_id TEXT NOT NULL,window_name TEXT NOT NULL,window_minutes INTEGER NOT NULL,used REAL NOT NULL,limit_value REAL,unit TEXT NOT NULL,resets_at TEXT,source TEXT NOT NULL,origin TEXT NOT NULL,plan TEXT,checked_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_agent_usage ON agent_usage(agent_id,window_name,checked_at DESC);
    `);
    this.prune();
  }

  private cutoff(): string { return new Date(this.now().getTime() - KEEP_DAYS * 86_400_000).toISOString(); }

  /** Drops readings past the kept month. Reads also skip them, so a store nobody writes to never serves them. */
  prune(): void { this.db.prepare('DELETE FROM agent_usage WHERE checked_at < ?').run(this.cutoff()); }

  close(): void { this.db.close(); }

  /**
   * Stores each reading once. The same observation (agent, window, source and
   * time) can come back many times, for example the Codex log fallback
   * returning the same line on every refresh, and is kept only the first time.
   * A check rather than a unique index, so a store that already holds
   * duplicates still opens.
   */
  save(readings: UsageReading[]): void {
    const insert = this.db.prepare(`INSERT INTO agent_usage(agent_id,window_name,window_minutes,used,limit_value,unit,resets_at,source,origin,plan,checked_at)
      SELECT ?,?,?,?,?,?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM agent_usage WHERE agent_id=? AND window_name=? AND origin=? AND checked_at=?)`);
    for (const r of readings) insert.run(r.agentId, r.window, r.windowMinutes, r.used, r.limit, r.unit, r.resetsAt ?? null, r.source, r.from, r.plan ?? null, r.checkedAt, r.agentId, r.window, r.from, r.checkedAt);
    this.prune();
  }

  /** The newest reading of each window for one agent, shortest window first. */
  latest(agentId: string): UsageReading[] {
    const rows = this.db.prepare(`
      SELECT * FROM agent_usage u WHERE agent_id=? AND checked_at>=? AND id=(
        SELECT id FROM agent_usage WHERE agent_id=u.agent_id AND window_name=u.window_name ORDER BY checked_at DESC, id DESC LIMIT 1)
      ORDER BY window_minutes`).all(agentId, this.cutoff());
    return rows.map(row => this.reading(row as Record<string, unknown>));
  }

  /** Every kept reading of one window, newest first. */
  history(agentId: string, window: string): UsageReading[] {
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
