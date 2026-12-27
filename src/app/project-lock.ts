// One approval writes into a project at a time, whichever acp server is
// writing it. Each server queues its own approvals, but two servers (the
// desktop app and a terminal acp ui, say) can serve one project. An approval
// works out what the files will hold from the project as it is when it
// starts, so a second write landing in between would leave both unable to
// tell a finished write from a partial one.
//
// The lock lives in the project's Git folder, so it holds whichever data
// folder each server uses. Its holder is the server and, once started, the
// Git process writing the files, each told apart from a reused process
// number by its start time. A holder that is no longer running gives the
// lock up; while the Git process of a killed server still runs, it does not.

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { processStarted, stillRunning } from '../process/identity.js';

const exec = promisify(execFile);

export interface ProjectLock { /** Records the process writing the files; it holds the lock if this server is killed. */ setWriter(pid: number): void }

interface Holder { token: string; owner: number; owner_started: string; writer: number | null; writer_started: string | null }

// This process's own start, asked once.
let ownStarted: string | undefined;

function open(file: string): DatabaseSync {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA busy_timeout = 10000; CREATE TABLE IF NOT EXISTS approval_lock (id INTEGER PRIMARY KEY CHECK (id = 1), token TEXT NOT NULL, owner INTEGER NOT NULL, owner_started TEXT NOT NULL, writer INTEGER, writer_started TEXT)');
  return db;
}

function live(holder: Holder): boolean {
  if (holder.writer !== null && holder.writer_started && stillRunning(holder.writer, holder.writer_started)) return true;
  return stillRunning(holder.owner, holder.owner_started);
}

/** Takes the project's approval lock, tries again for `waitMs`, and refuses after that. */
export async function withProjectLock<T>(root: string, work: (lock: ProjectLock) => Promise<T>, options: { waitMs?: number; pollMs?: number; started?: typeof processStarted } = {}): Promise<T> {
  const gitDir = (await exec('git', ['rev-parse', '--git-common-dir'], { cwd: root })).stdout.trim();
  const file = path.join(path.resolve(root, gitDir), 'acp-approval.sqlite');
  const started = options.started ?? processStarted;
  // Asked again until it is known: a holder stored as "unknown" would look dead
  // to a server that can read this one's start, and that server would take over.
  const self = options.started ? options.started(process.pid) : (ownStarted ??= processStarted(process.pid) ?? undefined);
  if (!self) throw Object.assign(new Error('acp could not tell which process it is, so it cannot hold this project\'s approval lock safely. Try again in a moment. If it keeps happening, restart acp; nothing has been written'), { status: 409 });
  const token = randomUUID();
  const db = open(file);
  try {
    const take = (): boolean => {
      db.exec('BEGIN IMMEDIATE');
      try {
        const holder = db.prepare('SELECT * FROM approval_lock WHERE id = 1').get() as Holder | undefined;
        // A holder in this process is live while its token is held; another one while it runs.
        if (holder && (holder.owner === process.pid && holder.owner_started === self ? held.has(holder.token) : live(holder))) { db.exec('COMMIT'); return false; }
        db.prepare('INSERT OR REPLACE INTO approval_lock(id, token, owner, owner_started, writer, writer_started) VALUES (1, ?, ?, ?, NULL, NULL)').run(token, process.pid, self);
        db.exec('COMMIT');
        return true;
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    };
    const end = Date.now() + (options.waitMs ?? 60_000);
    while (!take()) {
      if (Date.now() > end) throw Object.assign(new Error('Another approval is being written to this project now. Try again in a moment'), { status: 409 });
      await new Promise(resolve => setTimeout(resolve, options.pollMs ?? 100));
    }
    held.add(token);
    try {
      return await work({
        setWriter: pid => {
          const writerStarted = started(pid);
          if (!writerStarted) throw new Error('Could not record the process writing the change');
          const { changes } = db.prepare('UPDATE approval_lock SET writer = ?, writer_started = ? WHERE id = 1 AND token = ?').run(pid, writerStarted, token);
          // Git gets the patch only after this returns, so a lost lock writes nothing.
          if (!changes) throw new Error('This approval no longer holds the project\'s approval lock, so nothing was written');
        },
      });
    } finally {
      held.delete(token);
      db.prepare('DELETE FROM approval_lock WHERE id = 1 AND token = ?').run(token);
    }
  } finally {
    db.close();
  }
}

// Tokens of locks this process holds now.
const held = new Set<string>();
