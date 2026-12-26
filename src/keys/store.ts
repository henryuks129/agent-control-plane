// Where API keys are kept: the OS keychain where there is one, otherwise a
// `.env` file that Git ignores. A key is never written to acp's database,
// logs, prompts or Git (AGENTS.md rule 11), and never passed as a program
// argument, because arguments show in the process list to every user.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { forgetDotEnvCopy, parseDotEnvLine, withoutDotEnvCopies } from '../process/dotenv.js';
import { API_PROVIDERS, type ApiProvider } from './providers.js';

export type KeySource = 'keychain' | '.env' | 'environment';

export interface SecretBackend {
  name: Exclude<KeySource, 'environment'>;
  /** For a store kept in a file, its full path: two projects' .env files are two stores. */
  where?: string;
  get(name: string): Promise<string | undefined>;
  /** Like `get`, but throws when the store could not be asked, rather than answering "not there". */
  lookup?(name: string): Promise<string | undefined>;
  set(name: string, value: string): Promise<void>;
  remove(name: string): Promise<boolean>;
}

export type SecretExec = (binary: string, args: string[], input?: string) => Promise<{ code: number | null; stdout: string; stderr: string; missing: boolean }>;

/** Starts a program with no shell; `input` goes to its standard input. */
export const secretExec: SecretExec = (binary, args, input) => new Promise(resolve => {
  const child = spawn(binary, args, { stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  child.stdin.on('error', () => {});
  child.stdin.end(input ?? '');
  child.on('error', error => resolve({ code: null, stdout, stderr: String(error), missing: (error as NodeJS.ErrnoException).code === 'ENOENT' }));
  child.on('close', code => resolve({ code, stdout, stderr, missing: false }));
});

const SERVICE = 'acp';
// Keys are tokens. Refusing anything else keeps a pasted line with spaces
// or quotes out of the keychain's command input and the .env file.
const KEY_SHAPE = /^[A-Za-z0-9._~+/=:@-]{8,1024}$/;
const NAME_SHAPE = /^[A-Z][A-Z0-9_]*$/;

/** The OS keychain, or undefined where acp has no way to reach one. */
export function keychainBackend(platform: NodeJS.Platform = process.platform, exec: SecretExec = secretExec): SecretBackend | undefined {
  if (platform === 'darwin') {
    return {
      name: 'keychain',
      async get(name) {
        try { return await this.lookup!(name); } catch { return undefined; }
      },
      async lookup(name) {
        const result = await exec('/usr/bin/security', ['find-generic-password', '-s', SERVICE, '-a', name, '-w']);
        if (result.code === 0) return result.stdout.replace(/\r?\n$/, '') || undefined;
        // 44 is "the item could not be found"; anything else (a locked
        // keychain, a refused prompt) says nothing about whether it is there.
        if (result.code === 44 || result.missing) return undefined;
        throw new Error(`The system keychain could not read ${name}: ${result.stderr.trim() || `exit ${result.code}`}`);
      },
      async set(name, value) {
        // `security -i` reads its commands from standard input, so the key
        // never appears in the process list.
        const result = await exec('/usr/bin/security', ['-i'], `add-generic-password -U -s ${SERVICE} -a ${name} -l "acp ${name}" -w "${value}"\n`);
        if (result.code !== 0 || /error/i.test(result.stderr)) throw new Error('The keychain did not save the key.');
      },
      async remove(name) {
        // A lookup that fails is an error, not "nothing saved": the key may
        // be there and usable again once the keychain can be read.
        if (await this.lookup!(name) === undefined) return false;
        await exec('/usr/bin/security', ['delete-generic-password', '-s', SERVICE, '-a', name]);
        // Checked again: a failed delete leaves the key usable, and saying it
        // was removed would be wrong.
        if (await this.lookup!(name) !== undefined) throw new Error('The keychain did not remove the key.');
        return true;
      },
    };
  }
  if (platform === 'linux') {
    return {
      name: 'keychain',
      async get(name) {
        try { return await this.lookup!(name); } catch { return undefined; }
      },
      async lookup(name) {
        const result = await exec('secret-tool', ['lookup', 'service', SERVICE, 'account', name]);
        if (result.code === 0) return result.stdout.replace(/\r?\n$/, '') || undefined;
        // No tool: nothing can have been saved there. Exit 1 with nothing on
        // standard error is "not found"; a message (no D-Bus, a locked
        // keyring) means the keyring could not be asked.
        if (result.missing || (result.code === 1 && !result.stderr.trim())) return undefined;
        throw new Error(`The keyring could not read ${name}: ${result.stderr.trim() || `exit ${result.code}`}`);
      },
      async set(name, value) {
        // secret-tool reads the secret from standard input.
        const result = await exec('secret-tool', ['store', '--label', `acp ${name}`, 'service', SERVICE, 'account', name], value);
        if (result.missing) throw new Error('secret-tool is not installed.');
        if (result.code !== 0) throw new Error('The keyring did not save the key.');
      },
      async remove(name) {
        if (await this.lookup!(name) === undefined) return false;
        await exec('secret-tool', ['clear', 'service', SERVICE, 'account', name]);
        if (await this.lookup!(name) !== undefined) throw new Error('The keyring did not remove the key.');
        return true;
      },
    };
  }
  return undefined;
}

/** True when some folder from `dir` up holds `.git`: the file could be committed. */
function insideRepository(dir: string): boolean {
  for (let current = path.resolve(dir); ; current = path.dirname(current)) {
    if (fs.existsSync(path.join(current, '.git'))) return true;
    if (path.dirname(current) === current) return false;
  }
}

/** True when Git ignores the file, or there is surely no repository that could commit it. */
export const gitIgnores = async (file: string, env: NodeJS.ProcessEnv = process.env, exec: SecretExec = secretExec): Promise<boolean> => {
  const result = await exec('git', ['-C', path.dirname(file), 'check-ignore', '-q', path.basename(file)]);
  if (result.code === 0) return true;
  // Git missing or failing (128) says nothing about a repository that is
  // there, such as one with a damaged config. The key is written only when
  // nothing could point to one: no `.git` from the file upwards and no
  // variable that places Git's metadata somewhere else. Otherwise acp fails closed.
  if (result.missing || result.code === 128) {
    const elsewhere = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR'].some(name => Boolean(env[name]));
    return !elsewhere && !insideRepository(path.dirname(file));
  }
  return false;
};

/**
 * A lock shared by every acp of this person, for one file: `<file>.lock`,
 * holding its holder's token (process number and a random part, never
 * reused). It is always created whole, by linking a finished file into
 * place, which fails if the lock is there.
 *
 * A live holder's lock is never removed, however old. A dead holder's lock
 * is removed only by the acp that wins the claim for that very lock: a file
 * named from a hash of the dead lock's token, made with the same exclusive
 * create. Inside its claim the winner reads the lock again and removes it
 * only if it still holds that token. Tokens are never reused, so an acp
 * acting on an old view of the lock finds a different token and removes
 * nothing; and no file is ever removed while the acp that made it runs. A
 * claimant that died is succeeded by a claim named from its own token, so
 * no name is ever used twice. (Schemes that delete a lock and make a new one
 * by name, or reuse names, let a third acp in between.)
 */
type LockStep = { held: true } | { wait: true } | { again: true };
type LockHooks = { beforeClaim?: () => void; beforeTakeover?: () => void };

const newToken = () => `${process.pid}-${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;

type Seen = { text: string } | 'missing' | 'unreadable';
function readLock(file: string): Seen {
  try { return { text: fs.readFileSync(file, 'utf8') }; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable'; }
}

/** True while the process that wrote this token may be running. */
function tokenAlive(text: string): boolean {
  const pid = Number(text.trim().split(/[:-]/)[0]);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

/** Creates `file` holding `text`, whole, or returns false if it is there. */
function createWhole(file: string, text: string): boolean {
  const draft = `${file}.${Math.random().toString(36).slice(2)}.draft`;
  fs.writeFileSync(draft, text, { mode: 0o600, flag: 'wx' });
  try { fs.linkSync(draft, file); return true; }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') return false;
    // A file system without hard links cannot hold the lock at all: the same
    // as a read-only home, so reads fall back and changes are refused.
    if (code === 'EPERM' || code === 'ENOTSUP' || code === 'EOPNOTSUPP') throw new NoKeyLock(`acp could not hold the key lock in ${path.dirname(file)}: this file system does not allow it.`);
    throw error;
  }
  finally { fs.rmSync(draft, { force: true }); }
}

const claimFor = (lock: string, token: string) => `${lock}.claim.${createHash('sha256').update(token).digest('hex').slice(0, 16)}`;

/** Removes the dead lock `dead` if this acp wins the claim for it; false means another acp is on it. */
function takeOver(lock: string, dead: string, token: string, hooks: LockHooks): boolean {
  let target = dead;
  for (let depth = 0; depth < 32; depth++) {
    const claim = claimFor(lock, target);
    if (createWhole(claim, token)) {
      try {
        hooks.beforeTakeover?.();
        const now = readLock(lock);
        if (typeof now === 'object' && now.text === dead) fs.rmSync(lock, { force: true });
        return true;
      } finally {
        // Only its own claim, which no other acp removes while this one runs.
        const mine = readLock(claim);
        if (typeof mine === 'object' && mine.text === token) fs.rmSync(claim, { force: true });
      }
    }
    const holder = readLock(claim);
    if (holder === 'missing') continue; // just finished: try the claim again
    if (holder === 'unreadable' || tokenAlive(holder.text)) return false;
    target = holder.text; // the claimant died: claim after it, by its token
  }
  return false;
}

/** One try at the lock. */
function tryLock(file: string, token: string, hooks: LockHooks): LockStep {
  const lock = `${file}.lock`;
  if (createWhole(lock, token)) return { held: true };
  const seen = readLock(lock);
  if (seen === 'missing') return { again: true };
  // One acp cannot check (no access, say) counts as running.
  if (seen === 'unreadable' || tokenAlive(seen.text)) return { wait: true };
  hooks.beforeClaim?.();
  return takeOver(lock, seen.text, token, hooks) ? { again: true } : { wait: true };
}

function release(file: string, token: string): void {
  const lock = `${file}.lock`;
  // Its own lock only; no other acp removes a running holder's lock.
  const seen = readLock(lock);
  if (typeof seen === 'object' && seen.text === token) fs.rmSync(lock, { force: true });
}

/** Holds the lock while `work` runs, waiting without blocking: for work that itself waits, such as a keychain save. */
export async function withFileLockAsync<T>(file: string, work: () => Promise<T>, hooks: LockHooks = {}): Promise<T> {
  const token = newToken();
  const started = Date.now();
  for (let tries = 0; ; tries++) {
    const step = tryLock(file, token, hooks);
    if ('held' in step) break;
    if (Date.now() - started > 60_000) throw new Error('Keys are being changed by another acp; try again.');
    // A takeover is tried again at once, but never twice in a row without
    // letting other work run.
    await new Promise(resolve => setTimeout(resolve, 'again' in step && tries % 2 === 0 ? 0 : 25));
  }
  try { return await work(); } finally { release(file, token); }
}

/** The same lock for short work that does not wait, such as rewriting `.env`; it blocks while it waits. */
export function withFileLock<T>(file: string, work: () => T): T {
  const token = newToken();
  const started = Date.now();
  for (;;) {
    const step = tryLock(file, token, {});
    if ('held' in step) break;
    if (Date.now() - started > 5_000) throw new Error(`${file} is being changed by another acp; try again.`);
    if ('wait' in step) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  }
  try { return work(); } finally { release(file, token); }
}

/** Key sets known to be half-written, by store and service, kept where every acp of this person reads them. */
export interface Marks { has(id: string): boolean; add(id: string): void; delete(id: string): void }

/**
 * A read that says when the store could not be asked, rather than answering
 * "not there". Putting back, clearing and the marks that guard a half-saved
 * set rely on it: a locked keychain is not an empty one.
 */
const strict = (backend: SecretBackend, name: string) => (backend.lookup ?? backend.get).call(backend, name);

/** The mark for one service in one store. The keychain is one for every project; each .env is its own. */
export function markId(backend: SecretBackend, provider: ApiProvider): string {
  return `${backend.name}${backend.where ? `@${backend.where}` : ''}:${provider.id}`;
}

/**
 * Set on a store whose copy is older than the set saved in `newer`, so it is
 * not used. It names `newer`, so it counts only where `newer` is one of the
 * stores read: a set saved in one project's .env retires the shared keychain
 * copy for that project alone, not for every other project.
 */
function olderId(backend: SecretBackend, provider: ApiProvider, newer: SecretBackend): string {
  return `${markId(backend, provider)}:older-than:${markId(newer, provider)}`;
}

/** A short, one-way tag for a set of credentials, so a model list is matched to the key that fetched it without keeping the key. */
export function credentialTag(credentials: { key?: string; extra?: Record<string, string> }): string {
  const extra = Object.entries(credentials.extra ?? {}).sort(([a], [b]) => a.localeCompare(b));
  return createHash('sha256').update(JSON.stringify(['acp-models', credentials.key ?? '', extra])).digest('hex').slice(0, 16);
}

export function memoryMarks(): Marks { return new Set<string>(); }

export function fileMarks(dir: string): Marks {
  const file = path.join(dir, 'keys-partly-saved.json');
  const read = (): string[] => { try { const list = JSON.parse(fs.readFileSync(file, 'utf8')); return Array.isArray(list) ? list.filter(item => typeof item === 'string') : []; } catch { return []; } };
  const write = (list: string[]) => {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(list), { mode: 0o600 });
    fs.renameSync(temp, file);
  };
  return {
    has: id => read().includes(id),
    add: id => { const list = read(); if (!list.includes(id)) write([...list, id]); },
    delete: id => { const list = read(); if (list.includes(id)) write(list.filter(item => item !== id)); },
  };
}

/** A `.env` file, written only while Git ignores it, readable only by its owner. */
export function envFileBackend(file: string, ignored: (file: string) => Promise<boolean> = gitIgnores, io: { rename?: (from: string, to: string) => void } = {}): SecretBackend {
  const rename = io.rename ?? fs.renameSync;
  const read = (): string[] => {
    try { return fs.readFileSync(file, 'utf8').split(/\r?\n/); }
    catch (error) {
      // Only a missing file is empty. Any other failure, such as a file acp
      // may write but not read, would otherwise be overwritten with one line.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw new Error(`acp could not read ${file}, so it did not change it: ${(error as Error).message}`);
    }
  };
  // One name for the copy, so it can be checked with Git before a key is
  // written to it; the file lock keeps two writers off it.
  const temp = `${file}.acp-tmp`;
  const write = (lines: string[]) => {
    const text = lines.join('\n').replace(/\n*$/, '\n');
    // Written beside it and then moved into place, so a failed write leaves
    // the old file whole.
    fs.rmSync(temp, { force: true });
    try {
      fs.writeFileSync(temp, text, { mode: 0o600, flag: 'wx' });
      fs.chmodSync(temp, 0o600);
      rename(temp, file);
    } catch (error) {
      fs.rmSync(temp, { force: true });
      throw error;
    }
  };
  const update = async (change: (lines: string[]) => string[] | undefined): Promise<boolean> => {
    const staged = await ignored(temp);
    return withFileLock(file, () => {
      const next = change(read());
      if (!next) return false;
      // A link would have the change land in whatever file it points to.
      let linked = false;
      try { linked = fs.lstatSync(file).isSymbolicLink(); } catch { /* not there yet */ }
      if (linked) throw new Error(`${file} is a link, so acp will not write keys through it. Make it a plain file.`);
      // The copy is written first so the old file stays whole if acp stops;
      // rewriting in place could lose every other line. A copy Git can see
      // could be committed if acp stopped, so nothing is changed instead.
      if (!staged) throw new Error(`Git does not ignore ${path.basename(temp)}, the copy acp writes before replacing ${path.basename(file)}, so nothing was changed. Add .env* (or ${path.basename(temp)}) to .gitignore.`);
      write(next);
      return true;
    });
  };
  // Read the way the config loader reads, so `NAME = value` is found too.
  const matches = (line: string, name: string) => parseDotEnvLine(line)?.name === name;
  return {
    name: '.env',
    where: (() => { try { return path.join(fs.realpathSync(path.dirname(file)), path.basename(file)); } catch { return path.resolve(file); } })(),
    async get(name) {
      for (const line of read()) {
        const entry = parseDotEnvLine(line);
        if (entry?.name === name) return entry.value || undefined;
      }
      return undefined;
    },
    async set(name, value) {
      if (!(await ignored(file))) throw new Error(`${file} is not ignored by Git, so acp will not write a key to it. Add .env to .gitignore first.`);
      await update(lines => [...lines.filter(line => !matches(line, name) && line !== ''), `${name}=${value}`]);
    },
    async remove(name) {
      return update(lines => {
        const kept = lines.filter(line => !matches(line, name));
        return kept.length === lines.length ? undefined : kept.filter(line => line !== '');
      });
    },
  };
}

export interface KeyEntry {
  provider: ApiProvider;
  source: KeySource | null;
  /** Safe to show: never more than the last four characters. */
  masked: string;
  /** Extra settings, such as an account ID, and whether each is set. */
  extra: Array<{ env: string; label: string; set: boolean }>;
  /** `credentialTag` of what is saved now, to match a cached model list; never the key. */
  tag: string;
}

/**
 * Every value is checked before use, wherever it came from (a shell
 * variable is not checked when it is set). Redaction can only remove a value
 * it can find: one of eight characters or more, on one line.
 */
function checked(found: { key?: string; extra: Record<string, string>; keyName: string }): { key?: string; extra: Record<string, string> } {
  for (const [name, value] of [[found.keyName, found.key], ...Object.entries(found.extra)] as Array<[string, string | undefined]>) {
    if (value !== undefined && !KEY_SHAPE.test(value)) throw new Error(`${name} does not look like an API key: it should be one word of 8 or more characters with no spaces or quotes. acp will not send it.`);
  }
  return { ...(found.key ? { key: found.key } : {}), extra: found.extra };
}

export const mask = (key: string) => (key.length >= 20 ? `••••${key.slice(-4)}` : '••••');

/** The cross-process key lock cannot be held here (a read-only home, say). */
export class NoKeyLock extends Error {}

export class KeyStore {
  readonly backends: SecretBackend[];
  private readonly env: Record<string, string | undefined>;

  /** Called with each name whose saved value changed, so copies elsewhere can be dropped. */
  private readonly changed: (name: string) => void;

  /** Held across processes for a whole read or change of a key set. `change` is true for a save or removal. */
  private readonly lock: <T>(work: () => Promise<T>, change: boolean) => Promise<T>;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly marks: Marks;

  constructor(options: { backends: SecretBackend[]; env?: Record<string, string | undefined>; changed?: (name: string) => void; lock?: <T>(work: () => Promise<T>, change: boolean) => Promise<T>; marks?: Marks }) {
    this.marks = options.marks ?? memoryMarks();
    this.backends = options.backends;
    this.env = options.env ?? {};
    this.changed = options.changed ?? (() => {});
    this.lock = options.lock ?? (work => work());
  }

  /**
   * Runs one whole read, save or removal at a time, in this process and
   * (through the lock) across processes: two saves interleaved field by
   * field would leave one save's key with the other's account ID.
   */
  private serial<T>(work: () => Promise<T>, change = false): Promise<T> {
    const next = this.queue.then(() => this.lock(work, change));
    this.queue = next.catch(() => {});
    return next;
  }

  /** The value and where it came from. A saved key wins over the shell's. */
  async find(name: string): Promise<{ value: string; source: KeySource } | undefined> {
    for (const backend of this.backends) {
      const value = await backend.get(name);
      if (value) return { value, source: backend.name };
    }
    const value = this.env[name];
    return value ? { value, source: 'environment' } : undefined;
  }

  async read(name: string): Promise<string | undefined> { return (await this.find(name))?.value; }

  /**
   * The key and extra settings a provider needs, for one request, all from
   * the one place that holds the key: a key and an account ID from two
   * different saves would send a request under the wrong account.
   */
  async credentials(provider: ApiProvider): Promise<{ key?: string; extra: Record<string, string> }> {
    try { return checked(await this.serial(() => this.gather(provider))); }
    catch (error) {
      if (!(error instanceof NoKeyLock)) throw error;
      return checked(await this.withoutLock(provider, error));
    }
  }

  /**
   * A read where the lock cannot be held. One value is read whole, so a lone
   * key is safe. A key with settings is not: another acp could save a new
   * pair between the two reads. So a saved pair is refused, and only the
   * shell's, which no acp changes, is used.
   */
  private async withoutLock(provider: ApiProvider, why: NoKeyLock): Promise<{ key?: string; extra: Record<string, string>; keyName: string }> {
    const settings = (provider.extra ?? []).map(setting => setting.env);
    if (!settings.length) return this.gather(provider);
    for (const backend of this.backends) {
      for (const name of [provider.keyEnv, ...settings]) {
        if (await (backend.lookup ?? backend.get).call(backend, name)) {
          throw new Error(`${why.message} A saved ${provider.name} key and its settings are read only together, under that lock. Set them in your shell instead, or let acp write to that folder.`);
        }
      }
    }
    const extra: Record<string, string> = {};
    for (const name of settings) { const value = this.env[name]; if (value) extra[name] = value; }
    const key = this.env[provider.keyEnv];
    return { ...(key ? { key } : {}), extra, keyName: provider.keyEnv };
  }

  /**
   * Runs `work` (keeping a model list, say) only while these are still the
   * saved credentials, inside the same lock a removal takes: a list is never
   * kept for a key removed or replaced since it was fetched.
   */
  async whileSaved(provider: ApiProvider, credentials: { key?: string; extra?: Record<string, string> }, work: () => void): Promise<boolean> {
    // Without the lock nothing can be kept safely; the list is just fetched again.
    return this.serial(async () => {
      let now: { key?: string; extra: Record<string, string> };
      try { now = checked(await this.gather(provider)); } catch { return false; }
      if (credentialTag(now) !== credentialTag(credentials)) return false;
      work();
      return true;
    }).catch(error => { if (error instanceof NoKeyLock) return false; throw error; });
  }

  /** Where the key is, and the settings read from that same place. Settings and requests both use it. */
  private async gather(provider: ApiProvider): Promise<{ key?: string; extra: Record<string, string>; keyName: string; source: KeySource | null }> {
    const names = (provider.extra ?? []).map(setting => setting.env);
    const readAll = async (get: (name: string) => Promise<string | undefined>) => {
      const extra: Record<string, string> = {};
      for (const name of names) {
        const value = await get(name);
        if (value) extra[name] = value;
      }
      return extra;
    };
    for (const backend of this.backends) {
      // A newer set was saved below this store while its own could not be
      // checked or removed (its tool was missing, say): its copy is older.
      if (this.backends.some(newer => newer !== backend && this.marks.has(olderId(backend, provider, newer)))) continue;
      // A store that cannot be asked stops the request: falling through to
      // an older key further down would send it under the wrong account.
      const key = await (backend.lookup ?? backend.get).call(backend, provider.keyEnv);
      if (key) {
        // A save that failed and could not be put back may have left a new
        // key with an old account ID; it is not used until saved again.
        if (this.marks.has(markId(backend, provider))) throw new Error(`The ${provider.name} key in the ${backend.name === 'keychain' ? 'system keychain' : backend.name} was only partly saved or removed. Save it again with: acp keys add ${provider.id}, or remove it with: acp keys remove ${provider.id}.`);
        return { key, extra: await readAll(name => backend.get(name)), keyName: provider.keyEnv, source: backend.name };
      }
    }
    const key = this.env[provider.keyEnv];
    if (key) return { key, extra: await readAll(async name => this.env[name]), keyName: provider.keyEnv, source: 'environment' };
    // A local server with no key may still have its settings saved anywhere.
    return { extra: await readAll(name => this.read(name)), keyName: provider.keyEnv, source: null };
  }

  async save(provider: ApiProvider, key: string, extra: Record<string, string> = {}): Promise<KeySource> {
    if (!KEY_SHAPE.test(key)) throw new Error('That does not look like an API key: it should be one word with no spaces or quotes.');
    for (const [name, value] of Object.entries(extra)) {
      if (!(provider.extra ?? []).some(setting => setting.env === name) || !NAME_SHAPE.test(name)) throw new Error(`${provider.name} has no setting ${name}.`);
      if (!KEY_SHAPE.test(value)) throw new Error(`${name} should be one word with no spaces or quotes.`);
    }
    const values: Record<string, string> = { [provider.keyEnv]: key, ...extra };
    const names = [provider.keyEnv, ...(provider.extra ?? []).map(setting => setting.env)];
    const where = (backend: SecretBackend) => (backend.name === 'keychain' ? 'system keychain' : backend.name);
    return this.serial(async () => {
      // The first store that takes the whole set keeps it. A store that
      // refuses is put back as it was, so a working key is never lost to a
      // failed replacement. An older set left above the store that took the
      // new one is marked older for this project (see olderId). It is removed
      // only if it is this project's own, or half-written: a whole set in the
      // shared keychain may still be the key other projects use.
      const above: SecretBackend[] = [];
      let last: unknown;
      for (const backend of this.backends) {
        const before: Record<string, string | undefined> = {};
        // Read as requests read: a store that cannot be asked may hold an
        // older key that requests would stop at, so a key saved further down
        // would never be used. Saying so is better than saving it there.
        for (const name of names) {
          try { before[name] = await (backend.lookup ?? backend.get).call(backend, name); }
          catch (error) { throw new Error(`acp did not save the ${provider.name} key: ${error instanceof Error ? error.message : String(error)}`); }
        }
        // Marked before the first write, so a process that stops part way
        // leaves a set no read will use; cleared once it is whole or put back.
        const id = markId(backend, provider);
        const wasMarked = this.marks.has(id);
        this.marks.add(id);
        try {
          for (const [name, value] of Object.entries(values)) await backend.set(name, value);
          // A setting not given this time must not survive from an older save.
          for (const name of names) if (!(name in values) && before[name] !== undefined) await backend.remove(name);
        } catch (error) {
          last = error;
          try {
            for (const name of names) {
              const now = await strict(backend, name);
              if (now === before[name]) continue;
              if (before[name] === undefined) await backend.remove(name); else await backend.set(name, before[name]!);
            }
            if (!wasMarked) this.marks.delete(id);
          } catch {
            // Not put back: clear it instead, and if that fails too, mark it
            // so no read uses a half-written set.
            let cleared = true;
            for (const name of names) { try { if (await strict(backend, name) !== undefined) await backend.remove(name); if (await strict(backend, name) !== undefined) cleared = false; } catch { cleared = false; } }
            if (cleared) this.marks.delete(id);
            throw new Error(`The ${where(backend)} did not save the ${provider.name} key, and acp could not put back what it held for ${provider.name}${cleared ? ', so it was removed there' : '; it will not be used until you save it again or remove it'}. Nothing else was changed.`);
          }
          if (Object.values(before).some(value => value !== undefined)) above.push(backend);
          continue;
        }
        for (const name of names) this.changed(name);
        // Every other store holds, at most, an older set. All are marked so
        // before the new set can be read (its own mark goes last), so a
        // process that stops here never lets a read switch between the new
        // set and an old one as stores come and go. A mark below goes once
        // that store's set is gone; one above is kept, since a store that
        // could not be read now may be read again later.
        const index = this.backends.indexOf(backend);
        const below = this.backends.slice(index + 1);
        for (const other of this.backends) if (other !== backend) this.marks.add(olderId(other, provider, backend));
        for (const other of this.backends) if (other !== backend) this.marks.delete(olderId(backend, provider, other));
        this.marks.delete(id);
        // An older set further down would be used if this store could not
        // be read later, so it goes once the new one is in place.
        for (const lower of below) {
          try {
            for (const name of names) if (await strict(lower, name) !== undefined) await lower.remove(name);
            this.marks.delete(markId(lower, provider));
            this.marks.delete(olderId(lower, provider, backend));
          } catch {
            throw new Error(`The ${provider.name} key was saved in the ${where(backend)}, but an older one in the ${where(lower)} could not be removed. Remove it there.`);
          }
        }
        for (const higher of above) {
          if (!higher.where && !this.marks.has(markId(higher, provider))) continue;
          try {
            for (const name of names) if (await strict(higher, name) !== undefined) await higher.remove(name);
            // Its partial mark goes only once its older set is gone.
            this.marks.delete(markId(higher, provider));
          } catch {
            throw new Error(`The ${provider.name} key was saved in ${where(backend)}, but the older one in the ${where(higher)} could not be removed and is still the one used. Remove it there.`);
          }
        }
        return backend.name;
      }
      throw last instanceof Error ? last : new Error('No place to keep the key was found.');
    }, true);
  }

  /**
   * Removes the key and its settings from every store acp writes to. Says
   * which stores held it, which could not remove it, and whether the shell
   * still sets it (acp cannot change that).
   */
  async remove(provider: ApiProvider, afterwards?: () => void): Promise<{ removed: KeySource[]; failed: Array<{ source: KeySource; error: string }>; environment: boolean }> {
    // `afterwards` (dropping the model list, say) runs inside the same lock,
    // so it can never undo the work of a save that comes after this removal.
    return this.serial(async () => { const result = await this.removeAll(provider); afterwards?.(); return result; }, true);
  }

  private async removeAll(provider: ApiProvider): Promise<{ removed: KeySource[]; failed: Array<{ source: KeySource; error: string }>; environment: boolean }> {
    const removed: KeySource[] = [];
    const failed: Array<{ source: KeySource; error: string }> = [];
    const names = [provider.keyEnv, ...(provider.extra ?? []).map(setting => setting.env)];
    // Marked first in every store, so a removal that stops part way leaves
    // what is left unused; each mark goes once that store is cleared.
    for (const backend of this.backends) this.marks.add(markId(backend, provider));
    for (const backend of this.backends) {
      try {
        let any = false;
        for (const name of names) if (await backend.remove(name)) any = true;
        if (any) removed.push(backend.name);
        this.marks.delete(markId(backend, provider));
        for (const other of this.backends) if (other !== backend) this.marks.delete(olderId(backend, provider, other));
      } catch (error) {
        failed.push({ source: backend.name, error: error instanceof Error ? error.message : String(error) });
      }
    }
    for (const name of names) this.changed(name);
    return { removed, failed, environment: Boolean(this.env[provider.keyEnv]) };
  }

  async describe(): Promise<KeyEntry[]> {
    return Promise.all(API_PROVIDERS.map(async provider => {
      // The same choice of place that requests make, so a setting shows as
      // set only where it will be sent from.
      const found = await this.gather(provider).catch(() => ({ key: undefined, extra: {} as Record<string, string>, source: null }));
      const extra = (provider.extra ?? []).map(setting => ({ ...setting, set: Boolean(found.extra[setting.env]) }));
      return { provider, source: found.source, masked: found.key ? mask(found.key) : '', extra, tag: credentialTag(found) };
    }));
  }
}

/** The real store: keychain first, then `<root>/.env`, then the shell's environment. */
export function defaultKeyStore(root: string, env: NodeJS.ProcessEnv = process.env, options: { keychain?: SecretBackend | null; stateDir?: string } = {}): KeyStore {
  // The lock and the half-saved marks are the person's, not one folder's:
  // the keychain they guard is shared by every project.
  const stateDir = options.stateDir ?? path.join(os.homedir(), '.acp');
  const keychain = options.keychain === undefined ? keychainBackend() : options.keychain ?? undefined;
  // acp's config loader copies .env into the process environment. Those
  // copies are the file's, not the shell's: counted as the shell's, a key
  // removed from .env would still be used until acp restarted.
  const shell = withoutDotEnvCopies(env);
  return new KeyStore({ backends: [...(keychain ? [keychain] : []), envFileBackend(path.join(root, '.env'))], env: shell,
    changed: name => forgetDotEnvCopy(name, env),
    lock: async (work, change) => {
      try { fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 }); fs.accessSync(stateDir, fs.constants.W_OK); }
      catch (error) {
        // A read-only home (a container) has nowhere to hold the lock. A
        // save or removal is refused: the project's .env or the keychain may
        // still be writable, and two unlocked saves could mix one key with
        // the other's account ID. A read is told, and reads only what cannot
        // be mixed (see KeyStore.withoutLock).
        if (!change && ['EROFS', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw new NoKeyLock(`acp could not hold the key lock in ${stateDir}.`);
        throw new Error(`acp could not hold the key lock in ${stateDir}, so it changed no key: ${(error as Error).message}`);
      }
      return withFileLockAsync(path.join(stateDir, 'keys'), work);
    },
    marks: fileMarks(stateDir),
  });
}
