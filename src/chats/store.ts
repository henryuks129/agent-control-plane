// Imported conversations, in ACP's SQLite file. Each is filed under the
// repository it was found for, so one project never shows another's chats.

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ChatHit, ChatMessage, ChatSummary, FoundChat } from './types.js';

type Row = Record<string, any>;

const toSummary = (row: Row): ChatSummary => ({
  id: row.id, agent: row.agent, sourceId: row.source_id, kind: row.kind, parentId: row.parent_id ?? null,
  title: row.title, cwd: row.cwd, sourcePath: row.source_path, startedAt: row.started_at ?? null, updatedAt: row.updated_at ?? null,
  imported: true, importedAt: row.imported_at, messages: row.messages, redacted: row.redacted,
});

export class ChatStore {
  private db: DatabaseSync;

  constructor(dataDir: string) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.db = new DatabaseSync(path.join(dataDir, 'acp.sqlite'));
    this.db.exec(`
      PRAGMA busy_timeout = 10000;
      CREATE TABLE IF NOT EXISTS chats (
        project TEXT NOT NULL, id TEXT NOT NULL, agent TEXT NOT NULL, source_id TEXT NOT NULL, kind TEXT NOT NULL,
        parent_id TEXT, title TEXT NOT NULL, cwd TEXT NOT NULL, source_path TEXT NOT NULL,
        started_at TEXT, updated_at TEXT, imported_at TEXT NOT NULL, messages INTEGER NOT NULL, redacted INTEGER NOT NULL,
        PRIMARY KEY(project, id)
      );
      CREATE TABLE IF NOT EXISTS chat_messages (
        project TEXT NOT NULL, chat_id TEXT NOT NULL, n INTEGER NOT NULL, role TEXT NOT NULL, kind TEXT NOT NULL,
        tool TEXT, text TEXT NOT NULL, at TEXT,
        PRIMARY KEY(project, chat_id, n)
      );
      CREATE TABLE IF NOT EXISTS chat_generations (project TEXT PRIMARY KEY, generation INTEGER NOT NULL);
    `);
    this.db.function('acp_fold', { deterministic: true }, (value: unknown) => fold(String(value ?? '')));
  }

  close() { this.db.close(); }

  /** Goes up each time the project's chats are dropped. An import saves only while it is unchanged. */
  generation(project: string): number {
    const row = this.db.prepare('SELECT generation FROM chat_generations WHERE project = ?').get(project) as Row | undefined;
    return row?.generation ?? 0;
  }

  /**
   * Replaces whatever was imported for this chat before, in one transaction.
   * Refused if the project's chats were dropped since `generation` was read,
   * so an import already under way cannot bring them back.
   */
  save(project: string, chat: FoundChat, messages: ChatMessage[], redacted: number, importedAt: string, generation: number): ChatSummary {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (this.generation(project) !== generation) throw new Error('The project was removed while this import was under way; nothing more is stored');
      this.db.prepare('DELETE FROM chat_messages WHERE project = ? AND chat_id = ?').run(project, chat.id);
      this.db.prepare(`INSERT OR REPLACE INTO chats (project, id, agent, source_id, kind, parent_id, title, cwd, source_path, started_at, updated_at, imported_at, messages, redacted)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(project, chat.id, chat.agent, chat.sourceId, chat.kind, chat.parentId, chat.title, chat.cwd, chat.sourcePath, chat.startedAt, chat.updatedAt, importedAt, messages.length, redacted);
      const insert = this.db.prepare('INSERT INTO chat_messages (project, chat_id, n, role, kind, tool, text, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
      for (const message of messages) insert.run(project, chat.id, message.n, message.role, message.kind, message.tool ?? null, message.text, message.at ?? null);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return this.get(project, chat.id)!;
  }

  /** Removes every chat imported for `project`, with its messages, in one transaction. */
  forget(project: string) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM chat_messages WHERE project = ?').run(project);
      this.db.prepare('DELETE FROM chats WHERE project = ?').run(project);
      this.db.prepare('INSERT INTO chat_generations (project, generation) VALUES (?, 1) ON CONFLICT(project) DO UPDATE SET generation = generation + 1').run(project);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  list(project: string): ChatSummary[] {
    return (this.db.prepare('SELECT * FROM chats WHERE project = ? ORDER BY COALESCE(updated_at, imported_at) DESC').all(project) as Row[]).map(toSummary);
  }

  get(project: string, id: string): ChatSummary | undefined {
    const row = this.db.prepare('SELECT * FROM chats WHERE project = ? AND id = ?').get(project, id) as Row | undefined;
    return row ? toSummary(row) : undefined;
  }

  messages(project: string, id: string): ChatMessage[] {
    return (this.db.prepare('SELECT n, role, kind, tool, text, at FROM chat_messages WHERE project = ? AND chat_id = ? ORDER BY n').all(project, id) as Row[])
      .map(row => ({ n: row.n, role: row.role, kind: row.kind, ...(row.tool ? { tool: row.tool } : {}), text: row.text, ...(row.at ? { at: row.at } : {}) }));
  }

  /** Messages holding `text`, ignoring case in any script. Matched as plain text: no character is special. */
  search(project: string, text: string, limit = 50): ChatHit[] {
    // SQLite's own LIKE folds only ASCII letters, so both sides go through fold().
    const rows = this.db.prepare(`SELECT m.chat_id, m.n, m.role, m.text, c.title, c.agent FROM chat_messages m
      JOIN chats c ON c.project = m.project AND c.id = m.chat_id
      WHERE m.project = ? AND instr(acp_fold(m.text), acp_fold(?)) > 0 ORDER BY c.updated_at DESC, m.n LIMIT ?`).all(project, text, limit) as Row[];
    return rows.map(row => ({ chatId: row.chat_id, title: row.title, agent: row.agent, n: row.n, role: row.role, snippet: snippet(row.text, text) }));
  }
}

/** Unicode case folding close enough for search: composed form, then lower case. */
const fold = (text: string) => text.normalize('NFC').toLowerCase();

export function snippet(source: string, query: string): string {
  // The match is found with the search's own fold, lower-casing the whole
  // text, which reads context (a word-final Σ becomes ς). Lower case can be
  // longer than the text (İ becomes two characters), so each folded position
  // also remembers where in the text it came from, taken one character at a
  // time: context changes which letter, not how many.
  const text = source.normalize('NFC');
  let perCharacter = '';
  const from: number[] = [];
  for (let i = 0; i < text.length;) {
    const char = String.fromCodePoint(text.codePointAt(i)!);
    const lower = char.toLowerCase();
    for (let k = 0; k < lower.length; k++) from.push(i);
    perCharacter += lower;
    i += char.length;
  }
  const whole = fold(text);
  const folded = whole.length === perCharacter.length ? whole : perCharacter;
  const wanted = fold(query);
  const found = wanted ? folded.indexOf(wanted) : -1;
  const at = found < 0 ? 0 : from[found];
  // Through the end of the character the match's last folded character came
  // from, which may stand for more of the folded copy than the match uses.
  const last = found < 0 ? 0 : from[found + Math.max(0, wanted.length - 1)];
  const end = found < 0 ? 0 : last + String.fromCodePoint(text.codePointAt(last) ?? 32).length;
  const start = Math.max(0, at - 60);
  const piece = text.slice(start, end + 60).replace(/\s+/g, ' ').trim();
  return `${start > 0 ? '…' : ''}${piece}${end + 60 < text.length ? '…' : ''}`;
}
