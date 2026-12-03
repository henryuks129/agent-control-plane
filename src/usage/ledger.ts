// Usage snapshots reported by the agents, kept in ACP's SQLite file.
//
// Its own small class instead of more methods on `Store`: `Store` starts the
// whole task engine's schema, and `acp usage` and the status-line command run
// often and should open only what they read. The tables live in the same
// `acp.sqlite`, so there is still one database to back up.

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { UsageReading } from './readings.js';

// History is kept so a planner can see how fast a window fills. A month is
// more than the longest window any agent reports (a week).
const KEEP_DAYS = 30;

export class UsageLedger {
  private db: DatabaseSync;

  constructor(dataDir: string) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.db = new DatabaseSync(path.join(dataDir, 'acp.sqlite'));
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS agent_usage (id INTEGER PRIMARY KEY AUTOINCREMENT,agent_id TEXT NOT NULL,window_name TEXT NOT NULL,window_minutes INTEGER NOT NULL,used REAL NOT NULL,limit_value REAL,unit TEXT NOT NULL,resets_at TEXT,source TEXT NOT NULL,origin TEXT NOT NULL,plan TEXT,checked_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_agent_usage ON agent_usage(agent_id,window_name,checked_at DESC);
    `);
  }

  close(): void { this.db.close(); }

  save(readings: UsageReading[]): void {
    const insert = this.db.prepare('INSERT INTO agent_usage(agent_id,window_name,window_minutes,used,limit_value,unit,resets_at,source,origin,plan,checked_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)');
    for (const r of readings) insert.run(r.agentId, r.window, r.windowMinutes, r.used, r.limit, r.unit, r.resetsAt ?? null, r.source, r.from, r.plan ?? null, r.checkedAt);
    const cutoff = new Date(Date.now() - KEEP_DAYS * 86_400_000).toISOString();
    this.db.prepare('DELETE FROM agent_usage WHERE checked_at < ?').run(cutoff);
  }

  /** The newest reading of each window for one agent, shortest window first. */
  latest(agentId: string): UsageReading[] {
    const rows = this.db.prepare(`
      SELECT * FROM agent_usage u WHERE agent_id=? AND id=(
        SELECT id FROM agent_usage WHERE agent_id=u.agent_id AND window_name=u.window_name ORDER BY checked_at DESC, id DESC LIMIT 1)
      ORDER BY window_minutes`).all(agentId);
    return rows.map(row => this.reading(row as Record<string, unknown>));
  }

  /** Every kept reading of one window, newest first. */
  history(agentId: string, window: string): UsageReading[] {
    return this.db.prepare('SELECT * FROM agent_usage WHERE agent_id=? AND window_name=? ORDER BY checked_at DESC, id DESC').all(agentId, window).map(row => this.reading(row as Record<string, unknown>));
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
