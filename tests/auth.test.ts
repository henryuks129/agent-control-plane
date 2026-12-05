import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GithubAuth, oauthCookieName as nameFor } from '../src/auth/github.js';
import { decryptSecret, encryptSecret } from '../src/security/secrets.js';
import { startUi } from '../src/cli/ui.js';
import { Store } from '../src/storage/db.js';

const encryptionKey = Buffer.alloc(32, 7).toString('base64');
const config = { clientId: 'client-id', clientSecret: 'client-secret', callbackUrl: 'https://acp.example/auth/github/callback', encryptionKey };

/** Answers GitHub's token and profile requests without the network. */
const github: typeof fetch = (async (input: string | URL | Request) => {
  const url = String(input);
  if (url.endsWith('/login/oauth/access_token')) return new Response(JSON.stringify({ access_token: 'test-access-token' }));
  if (url.endsWith('/user')) return new Response(JSON.stringify({ id: 1, login: 'octo' }));
  return new Response('{}', { status: 404 });
}) as typeof fetch;

function withStore(work: (store: Store) => Promise<void> | void) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-auth-'));
  const store = new Store(root);
  return Promise.resolve(work(store)).finally(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
}

test('the return path after sign-in cannot lead to another site', async () => {
  await withStore(store => {
    const auth = new GithubAuth(store, config, github);
    // Browsers read a backslash after the first slash as a second slash, so
    // "/\evil.example" goes to evil.example.
    for (const returnTo of ['/\\evil.example', '/\\/evil.example', '//evil.example', 'https://evil.example', '/\tevil', '/%5Cevil.example']) {
      assert.throws(() => auth.begin(returnTo), /Invalid return path/, returnTo);
    }
    assert.ok(auth.begin('/workspace?tab=repos'));
  });
});

test('a sign-in only completes in the browser that started it', async () => {
  await withStore(async store => {
    const auth = new GithubAuth(store, config, github);
    // Someone starts a sign-in with their own GitHub account and sends the
    // callback link to the person, who would be signed in as them.
    const state = new URL(auth.begin('/app')).searchParams.get('state')!;
    await assert.rejects(auth.complete('code', state, undefined), /sign-in was started in another browser/);
    const again = new URL(auth.begin('/app')).searchParams.get('state')!;
    await assert.rejects(auth.complete('code', again, 'some-other-state'), /sign-in was started in another browser/);
    // The state itself is not the proof: it travels in the callback link.
    const bare = new URL(auth.begin('/app')).searchParams.get('state')!;
    await assert.rejects(auth.complete('code', bare, bare), /sign-in was started in another browser/);
    const mine = new URL(auth.begin('/app')).searchParams.get('state')!;
    const session = await auth.complete('code', mine, auth.browserProof(mine));
    assert.equal(session.returnTo, '/app');
  });
});

test('the sign-in start sets the state cookie the callback checks', async () => {
  const previous = { ...process.env };
  Object.assign(process.env, { GITHUB_OAUTH_CLIENT_ID: 'id', GITHUB_OAUTH_CLIENT_SECRET: 'secret', GITHUB_OAUTH_CALLBACK_URL: 'http://127.0.0.1/auth/github/callback', ACP_SECRET_ENCRYPTION_KEY: encryptionKey });
  await withStore(async store => {
    const server = startUi({ store, config: { worktreeDir: 'w', dataDir: 'd' } } as any, 0);
    await new Promise<void>(resolve => server.once('listening', () => resolve()));
    try {
      const response = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/auth/github/start`, { redirect: 'manual' });
      const state = new URL(response.headers.get('location')!).searchParams.get('state');
      const cookie = response.headers.get('set-cookie') ?? '';
      const auth = new GithubAuth(store);
      assert.match(cookie, new RegExp(`^${nameFor(state!, auth.cookieTag())}=${auth.browserProof(state!)};`));
      // Other programs on this host receive the cookie too, so it never holds the state.
      assert.ok(!cookie.includes(state!));
      assert.match(cookie, /HttpOnly/);
      assert.match(cookie, /Path=\/auth\/github/);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
      process.env = previous;
    }
  });
});

test('a linked repository must be a GitHub address', async () => {
  const saved: unknown[] = [];
  const acp = { store: { userSession: () => ({ id: 's' }), saveGithubProject: (project: unknown) => saved.push(project) }, config: { worktreeDir: 'w', dataDir: 'd' } };
  const server = startUi(acp as any, 0);
  await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const link = (htmlUrl: string) => fetch(`${base}/api/projects/github`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: 'acp_session=s' }, body: JSON.stringify({ id: '1', fullName: 'o/r', htmlUrl, defaultBranch: 'main' }) });
  try {
    // The page shows this address as a link, so javascript: would run on click.
    assert.equal((await link('javascript:alert(document.cookie)')).status, 400);
    assert.equal((await link('https://evil.example/o/r')).status, 400);
    assert.equal(saved.length, 0);
    assert.equal((await link('https://github.com/o/r')).status, 201);
    assert.equal(saved.length, 1);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});

test('an encrypted secret with a shortened tag is refused', () => {
  const [iv, tag, ciphertext] = encryptSecret('token-value', encryptionKey).split('.');
  // GCM checks only as many tag bytes as it is given unless told the length.
  const short = Buffer.from(tag, 'base64url').subarray(0, 4).toString('base64url');
  assert.throws(() => decryptSecret([iv, short, ciphertext].join('.'), encryptionKey));
  assert.equal(decryptSecret([iv, tag, ciphertext].join('.'), encryptionKey), 'token-value');
});

test('over HTTPS the sign-in cookie is a __Host- cookie, so a sibling site cannot plant one', async () => {
  const previous = { ...process.env };
  const realFetch = globalThis.fetch;
  Object.assign(process.env, { GITHUB_OAUTH_CLIENT_ID: 'id', GITHUB_OAUTH_CLIENT_SECRET: 'secret', GITHUB_OAUTH_CALLBACK_URL: 'https://acp.example.com/auth/github/callback', ACP_SECRET_ENCRYPTION_KEY: encryptionKey });
  await withStore(async store => {
    globalThis.fetch = github;
    const server = startUi({ store, config: { worktreeDir: 'w', dataDir: 'd' } } as any, 0);
    await new Promise<void>(resolve => server.once('listening', () => resolve()));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      const response = await realFetch(`${base}/auth/github/start`, { redirect: 'manual' });
      const state = new URL(response.headers.get('location')!).searchParams.get('state')!;
      const cookie = response.headers.getSetCookie()[0];
      // Browsers refuse a __Host- cookie that names a Domain, is not Secure or is not on /.
      assert.match(cookie, /^__Host-acp_oauth_/);
      assert.match(cookie, /; Secure/);
      assert.match(cookie, /; Path=\/;/);
      assert.doesNotMatch(cookie, /Domain=/i);
      const [name, value] = cookie.split(';')[0].split('=');
      // A cookie under the unprefixed name, as evil.example.com could set for
      // .example.com, is not read.
      const planted = await realFetch(`${base}/auth/github/callback?code=c&state=${state}`, { redirect: 'manual', headers: { cookie: `${name.replace('__Host-', '')}=${value}` } });
      assert.notEqual(planted.status, 302);
      const done = await realFetch(`${base}/auth/github/callback?code=c&state=${state}`, { redirect: 'manual', headers: { cookie: `${name}=${value}` } });
      assert.equal(done.status, 302);
      assert.ok(done.headers.getSetCookie().some(value => value.startsWith(`${name}=;`) && /Path=\/;/.test(value) && /Secure/.test(value)));
    } finally {
      globalThis.fetch = realFetch;
      await new Promise<void>(resolve => server.close(() => resolve()));
      process.env = previous;
    }
  });
});

test('two sign-ins in one browser each keep their own binding', async () => {
  const previous = { ...process.env };
  const realFetch = globalThis.fetch;
  Object.assign(process.env, { GITHUB_OAUTH_CLIENT_ID: 'id', GITHUB_OAUTH_CLIENT_SECRET: 'secret', GITHUB_OAUTH_CALLBACK_URL: 'http://127.0.0.1/auth/github/callback', ACP_SECRET_ENCRYPTION_KEY: encryptionKey });
  await withStore(async store => {
    // GitHub sign-in reads the global fetch when the server starts; ACP itself is called with the real one.
    globalThis.fetch = github;
    const server = startUi({ store, config: { worktreeDir: 'w', dataDir: 'd' } } as any, 0);
    await new Promise<void>(resolve => server.once('listening', () => resolve()));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      const start = async () => {
        const response = await realFetch(`${base}/auth/github/start`, { redirect: 'manual' });
        const state = new URL(response.headers.get('location')!).searchParams.get('state')!;
        return { state, cookie: (response.headers.get('set-cookie') ?? '').split(';')[0] };
      };
      const older = await start();
      const newer = await start();
      // Each flow has its own cookie, so the newer one does not replace the older.
      assert.notEqual(older.cookie.split('=')[0], newer.cookie.split('=')[0]);
      const done = await realFetch(`${base}/auth/github/callback?code=c&state=${older.state}`, { redirect: 'manual', headers: { cookie: `${older.cookie}; ${newer.cookie}` } });
      assert.equal(done.status, 302);
      const cleared = done.headers.getSetCookie().filter(value => /Max-Age=0/.test(value)).map(value => value.split('=')[0]);
      // Finishing the older flow clears its own cookie and leaves the newer one.
      assert.deepEqual(cleared, [nameFor(older.state, new GithubAuth(store).cookieTag())]);
      const second = await realFetch(`${base}/auth/github/callback?code=c&state=${newer.state}`, { redirect: 'manual', headers: { cookie: newer.cookie } });
      assert.equal(second.status, 302);
    } finally {
      globalThis.fetch = realFetch;
      await new Promise<void>(resolve => server.close(() => resolve()));
      process.env = previous;
    }
  });
});

test('a callback refused by the browser check leaves the sign-in to finish', async () => {
  await withStore(async store => {
    const auth = new GithubAuth(store, config, github);
    const state = new URL(auth.begin('/app')).searchParams.get('state')!;
    await assert.rejects(auth.complete('code', state, 'someone-else'), /another browser/);
    // The browser that started it can still finish, once.
    assert.equal((await auth.complete('code', state, auth.browserProof(state))).returnTo, '/app');
    await assert.rejects(auth.complete('code', state, auth.browserProof(state)), /expired/);
  });
});

test('sign-in cookies stay bounded: stale ones are cleared, and five pending is the limit', async () => {
  const previous = { ...process.env };
  Object.assign(process.env, { GITHUB_OAUTH_CLIENT_ID: 'id', GITHUB_OAUTH_CLIENT_SECRET: 'secret', GITHUB_OAUTH_CALLBACK_URL: 'http://127.0.0.1/auth/github/callback', ACP_SECRET_ENCRYPTION_KEY: encryptionKey });
  await withStore(async store => {
    const server = startUi({ store, config: { worktreeDir: 'w', dataDir: 'd' } } as any, 0);
    await new Promise<void>(resolve => server.once('listening', () => resolve()));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const start = (cookie: string) => fetch(`${base}/auth/github/start`, { redirect: 'manual', headers: cookie ? { cookie } : {} });
    try {
      const stale = `${nameFor('gone', new GithubAuth(store).cookieTag())}=gone`;
      const first = await start(stale);
      assert.equal(first.status, 302);
      const cleared = first.headers.getSetCookie().filter(value => /Max-Age=0/.test(value)).map(value => value.split('=')[0]);
      assert.deepEqual(cleared, [nameFor('gone', new GithubAuth(store).cookieTag())]);
      const jar = [first.headers.getSetCookie()[0].split(';')[0]];
      for (let i = 0; i < 4; i++) jar.push((await start(jar.join('; '))).headers.getSetCookie()[0].split(';')[0]);
      assert.equal(jar.length, 5);
      const sixth = await start(jar.join('; '));
      assert.notEqual(sixth.status, 302);
      assert.match(await sixth.text(), /Too many GitHub sign-ins/);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
      process.env = previous;
    }
  });
});

test('another ACP on the same host keeps its sign-in cookies', async () => {
  const previous = { ...process.env };
  Object.assign(process.env, { GITHUB_OAUTH_CLIENT_ID: 'id', GITHUB_OAUTH_CLIENT_SECRET: 'secret', GITHUB_OAUTH_CALLBACK_URL: 'http://127.0.0.1/auth/github/callback', ACP_SECRET_ENCRYPTION_KEY: encryptionKey });
  await withStore(async store => {
    const server = startUi({ store, config: { worktreeDir: 'w', dataDir: 'd' } } as any, 0);
    await new Promise<void>(resolve => server.once('listening', () => resolve()));
    try {
      // Browsers share cookies across ports, so a second ACP's cookies arrive here too.
      const otherDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-auth-other-'));
      const other = new Store(otherDir); const otherTag = new GithubAuth(other).cookieTag(); other.close(); fs.rmSync(otherDir, { recursive: true, force: true });
      const others = Array.from({ length: 5 }, (_, i) => `${nameFor(`s${i}`, otherTag)}=s${i}`).join('; ');
      const response = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/auth/github/start`, { redirect: 'manual', headers: { cookie: others } });
      assert.equal(response.status, 302);
      assert.deepEqual(response.headers.getSetCookie().filter(value => /Max-Age=0/.test(value)), []);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
      process.env = previous;
    }
  });
});

test('each ACP database has its own lasting instance id, even at the same path', () => {
  // Containers all keep their data at /var/lib/acp, on separate volumes.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-instance-'));
  try {
    const first = new Store(dir); const id = first.instanceId(); first.close();
    const again = new Store(dir); assert.equal(again.instanceId(), id); again.close();
    fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir);
    const other = new Store(dir); assert.notEqual(other.instanceId(), id); other.close();
    assert.match(id, /^[0-9a-f]{16}$/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a copy of the database run at another address keeps its own sign-in cookies', () => {
  // A copied database keeps the instance id, so the tag must also follow where GitHub sends the browser back.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-copy-'));
  const copyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-copy-'));
  try {
    const original = new Store(dir); original.instanceId(); original.close();
    fs.cpSync(dir, copyDir, { recursive: true });
    const first = new Store(dir); const copy = new Store(copyDir);
    try {
      assert.equal(copy.instanceId(), first.instanceId());
      const here = new GithubAuth(first, config, github).cookieTag();
      const there = new GithubAuth(copy, { ...config, callbackUrl: 'https://acp.example:8443/auth/github/callback' }, github).cookieTag();
      assert.notEqual(here, there);
      assert.equal(new GithubAuth(first, config, github).cookieTag(), here);
      assert.match(here, /^[0-9a-f]{16}$/);
    } finally { first.close(); copy.close(); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(copyDir, { recursive: true, force: true }); }
});

test('expired sign-ins are pruned, not read on every start', () => withStore(store => {
  const past = new Date(Date.now() - 60_000).toISOString();
  const future = new Date(Date.now() + 60_000).toISOString();
  // Seeded directly: saving a state prunes too, and this checks the listing alone.
  const db = (store as unknown as { db: { prepare(sql: string): { run(...values: string[]): void } } }).db;
  for (let i = 0; i < 50; i++) db.prepare('INSERT INTO oauth_states(state,return_to,expires_at,created_at) VALUES(?,?,?,?)').run(`old${i}`, '/app', past, past);
  db.prepare('INSERT INTO oauth_states(state,return_to,expires_at,created_at) VALUES(?,?,?,?)').run('live', '/app', future, past);
  assert.deepEqual(store.pendingOAuthStates(), ['live']);
  const rows = (store as unknown as { db: { prepare(sql: string): { get(): { n: number } } } }).db.prepare('SELECT COUNT(*) AS n FROM oauth_states').get().n;
  assert.equal(rows, 1, 'expired sign-ins are deleted');
  // A new sign-in also clears abandoned ones, so they go even when no browser sends a cookie.
  store.saveOAuthState({ state: 'old-again', returnTo: '/app', createdAt: past, expiresAt: past });
  store.saveOAuthState({ state: 'next', returnTo: '/app', createdAt: past, expiresAt: future });
  assert.deepEqual(['old-again', 'next'].map(state => store.oauthStatePending(state)), [false, true]);
  assert.equal((store as unknown as { db: { prepare(sql: string): { get(): { n: number } } } }).db.prepare('SELECT COUNT(*) AS n FROM oauth_states').get().n, 2);
}));

test('the number of sign-ins waiting at once is capped for the whole ACP', () => withStore(store => {
  const auth = new GithubAuth(store, config, github);
  for (let i = 0; i < 1000; i++) auth.begin('/app');
  assert.throws(() => auth.begin('/app'), /Too many GitHub sign-ins are waiting/);
  assert.equal(store.pendingOAuthStates().length, 1000);
}));
