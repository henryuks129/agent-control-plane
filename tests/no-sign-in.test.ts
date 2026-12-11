import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startUi } from '../src/cli/ui.js';
import { allowedHostNames, trustedOrigins } from '../src/cli/guard.js';
import { loadConfig } from '../src/core/config.js';
import { apiToken } from '../src/sessions/api.js';

// acp has no sign-in of its own: each agent signs in through its maker's own
// tool. These are the routes and settings the old GitHub sign-in used.

test('the old sign-in routes and the pages that needed them are gone', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-no-sign-in-'));
  const acp = { listTasks: () => [], config: { dataDir, worktreeDir: path.join(dataDir, 'worktrees') } };
  const headers = { authorization: `Bearer ${apiToken(dataDir)}` };
  const server = startUi(acp as any, 0);
  await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    for (const gone of ['/auth/github/start', '/auth/github/callback?code=c&state=s', '/api/me', '/api/github/repos', '/api/projects/github', '/api/libraries'])
      assert.equal((await fetch(`${base}${gone}`, { redirect: 'manual', headers })).status, 404, gone);
    for (const gone of ['/auth/logout', '/api/credentials/nvidia', '/api/projects/github', '/api/libraries'])
      assert.equal((await fetch(`${base}${gone}`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: '{}' })).status, 404, gone);
    for (const page of ['/', '/app', '/connect', '/workspace']) assert.doesNotMatch(await (await fetch(`${base}${page}`)).text(), /auth\/github|Connect GitHub|Sign in with GitHub/, page);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('the sign-in callback address no longer widens which hosts and origins acp trusts', () => {
  const env = { GITHUB_OAUTH_CALLBACK_URL: 'https://login.example.org/auth/github/callback' };
  assert.equal(allowedHostNames(env, '127.0.0.1').has('login.example.org'), false);
  assert.equal(trustedOrigins(env).has('https://login.example.org'), false);
});

test('the NVIDIA key still comes from NVIDIA_API_KEY', () => {
  const before = process.env.NVIDIA_API_KEY;
  process.env.NVIDIA_API_KEY = 'nvapi-test-value';
  try { assert.equal(loadConfig().nvidia.apiKey, 'nvapi-test-value'); }
  finally { if (before === undefined) delete process.env.NVIDIA_API_KEY; else process.env.NVIDIA_API_KEY = before; }
});

test('explicit cleanup removes what the old sign-in saved, saved GitHub tokens included', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { Store } = await import('../src/storage/db.js');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-no-sign-in-db-'));
  const old = new DatabaseSync(path.join(dataDir, 'acp.sqlite'));
  old.exec(`CREATE TABLE oauth_states (state TEXT PRIMARY KEY);
    CREATE TABLE user_sessions (id TEXT PRIMARY KEY, access_token_ciphertext TEXT NOT NULL);
    INSERT INTO user_sessions VALUES ('s-1', 'ciphertext');
    CREATE TABLE user_credentials (session_id TEXT NOT NULL, secret_ciphertext TEXT NOT NULL);
    CREATE TABLE github_projects (session_id TEXT NOT NULL);
    CREATE TABLE workspace_libraries (id TEXT PRIMARY KEY);`);
  old.close();
  const migrated = new Store(dataDir);
  migrated.purgeLegacyAuth();
  migrated.close();
  const after = new DatabaseSync(path.join(dataDir, 'acp.sqlite'));
  try {
    const left = (after.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name IN ('oauth_states','user_sessions','user_credentials','github_projects','workspace_libraries')`).all() as Array<{ name: string }>).map(row => row.name);
    assert.deepEqual(left, []);
  } finally { after.close(); fs.rmSync(dataDir, { recursive: true, force: true }); }
});

test('opening the store preserves legacy rows until explicit cleanup', async () => {
 const {DatabaseSync}=await import('node:sqlite'); const {Store}=await import('../src/storage/db.js');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'acp-purge-')); const file=path.join(dir,'acp.sqlite');
 const db=new DatabaseSync(file);db.exec("PRAGMA secure_delete=OFF; CREATE TABLE user_sessions(id TEXT,access_token_ciphertext TEXT);INSERT INTO user_sessions VALUES('s','legacy-cipher-marker-xyz');");db.close();
 const store=new Store(dir);const check=new DatabaseSync(file);
 try { assert.equal((check.prepare('SELECT count(*) AS n FROM user_sessions').get() as any).n,1);check.close();store.purgeLegacyAuth();store.close();assert.equal(fs.readFileSync(file).includes(Buffer.from('legacy-cipher-marker-xyz')),false); } finally {fs.rmSync(dir,{recursive:true,force:true});}
});

test('legacy cleanup refuses success while a WAL reader prevents checkpointing', async () => {
 const {DatabaseSync}=await import('node:sqlite');const {Store}=await import('../src/storage/db.js');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'acp-purge-wal-'));const file=path.join(dir,'acp.sqlite');
 const seed=new DatabaseSync(file);seed.exec("PRAGMA journal_mode=WAL; PRAGMA secure_delete=OFF; CREATE TABLE user_sessions(id TEXT,access_token_ciphertext TEXT);INSERT INTO user_sessions VALUES('s','wal-legacy-marker');");seed.close();
 const store=new Store(dir);const reader=new DatabaseSync(file);reader.exec('BEGIN');reader.prepare('SELECT * FROM user_sessions').all();
 try {assert.throws(()=>store.purgeLegacyAuth(),/checkpoint|reader/i);reader.exec('ROLLBACK');store.purgeLegacyAuth();store.close();assert.equal(fs.readFileSync(file).includes(Buffer.from('wal-legacy-marker')),false);}finally{reader.close();fs.rmSync(dir,{recursive:true,force:true});}
});

test('legacy cleanup sanitizes pages freed before cleanup was enabled', async()=>{
 const {DatabaseSync}=await import('node:sqlite');const {Store}=await import('../src/storage/db.js');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'acp-retired-secret-'));const file=path.join(dir,'acp.sqlite');const marker='retired-legacy-credential-'+ 'q'.repeat(400);
 const db=new DatabaseSync(file);db.exec('PRAGMA secure_delete=OFF;CREATE TABLE user_sessions(id INTEGER,access_token_ciphertext TEXT);CREATE TABLE retained(value TEXT);BEGIN');
 db.prepare('INSERT INTO retained VALUES(?)').run('keep');const add=db.prepare('INSERT INTO user_sessions VALUES(?,?)');for(let n=0;n<1000;n++)add.run(n,marker);db.exec('COMMIT;DELETE FROM user_sessions');db.close();assert.equal(fs.readFileSync(file).includes(Buffer.from(marker)),true);
 const store=new Store(dir);try{store.purgeLegacyAuth();store.close();assert.equal(fs.readFileSync(file).includes(Buffer.from(marker)),false);const after=new DatabaseSync(file);try{assert.equal((after.prepare('SELECT value FROM retained').get() as any).value,'keep')}finally{after.close()}}finally{fs.rmSync(dir,{recursive:true,force:true})}
});
