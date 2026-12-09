import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Older versions of acp had a GitHub sign-in that saved encrypted access
// tokens and keys in acp.sqlite. `acp purge-legacy-auth` removes them. It runs
// only when asked, so no other command ever makes this destructive change.
const LEGACY_TABLES = ['oauth_states', 'user_credentials', 'github_projects', 'workspace_libraries', 'user_sessions'];

export function purgeLegacyAuth(dataDir: string) {
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, 'acp.sqlite'));
  try {
    db.exec('PRAGMA secure_delete = ON;');
    db.exec(LEGACY_TABLES.map(table => `DROP TABLE IF EXISTS ${table};`).join(' '));
    // Older deletions may have left ciphertext on pages already on the freelist.
    const checkpoint = () => {
      const result = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as { busy: number; log: number; checkpointed: number };
      if (result.busy !== 0 || result.log !== result.checkpointed) throw new Error('Legacy cleanup needs an exclusive WAL checkpoint. Stop database readers and retry.');
    };
    checkpoint();
    db.exec('VACUUM');
    checkpoint();
  } finally {
    db.close();
  }
}
