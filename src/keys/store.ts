// Where API keys are kept: the OS keychain where there is one, otherwise a
// `.env` file that Git ignores. A key is never written to acp's database,
// logs, prompts or Git (AGENTS.md rule 11), and never passed as a program
// argument, because arguments show in the process list to every user.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { forgetDotEnvCopy, withoutDotEnvCopies } from '../core/dotenv.js';
import { API_PROVIDERS, type ApiProvider } from './providers.js';

export type KeySource = 'keychain' | '.env' | 'environment';

export interface SecretBackend {
  name: Exclude<KeySource, 'environment'>;
  get(name: string): Promise<string | undefined>;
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
        const result = await exec('/usr/bin/security', ['find-generic-password', '-s', SERVICE, '-a', name, '-w']);
        return result.code === 0 ? result.stdout.replace(/\r?\n$/, '') || undefined : undefined;
      },
      async set(name, value) {
        // `security -i` reads its commands from standard input, so the key
        // never appears in the process list.
        const result = await exec('/usr/bin/security', ['-i'], `add-generic-password -U -s ${SERVICE} -a ${name} -l "acp ${name}" -w "${value}"\n`);
        if (result.code !== 0 || /error/i.test(result.stderr)) throw new Error('The keychain did not save the key.');
      },
      async remove(name) {
        if (await this.get(name) === undefined) return false;
        await exec('/usr/bin/security', ['delete-generic-password', '-s', SERVICE, '-a', name]);
        // Checked again: a failed delete leaves the key usable, and saying it
        // was removed would be wrong.
        if (await this.get(name) !== undefined) throw new Error('The keychain did not remove the key.');
        return true;
      },
    };
  }
  if (platform === 'linux') {
    return {
      name: 'keychain',
      async get(name) {
        const result = await exec('secret-tool', ['lookup', 'service', SERVICE, 'account', name]);
        return result.code === 0 ? result.stdout.replace(/\r?\n$/, '') || undefined : undefined;
      },
      async set(name, value) {
        // secret-tool reads the secret from standard input.
        const result = await exec('secret-tool', ['store', '--label', `acp ${name}`, 'service', SERVICE, 'account', name], value);
        if (result.missing) throw new Error('secret-tool is not installed.');
        if (result.code !== 0) throw new Error('The keyring did not save the key.');
      },
      async remove(name) {
        if (await this.get(name) === undefined) return false;
        await exec('secret-tool', ['clear', 'service', SERVICE, 'account', name]);
        if (await this.get(name) !== undefined) throw new Error('The keyring did not remove the key.');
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

/** Holds a lock file while `work` runs, so an `acp keys` and the app never rewrite `.env` over each other. */
function withFileLock<T>(file: string, work: () => T): T {
  const lock = `${file}.lock`;
  const started = Date.now();
  for (;;) {
    try {
      fs.closeSync(fs.openSync(lock, 'wx', 0o600));
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      // A lock left by a process that died is old; nothing holds one for long.
      try { if (Date.now() - fs.statSync(lock).mtimeMs > 10_000) { fs.rmSync(lock, { force: true }); continue; } } catch { continue; }
      if (Date.now() - started > 5_000) throw new Error(`${file} is being changed by another acp; try again.`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  try { return work(); } finally { fs.rmSync(lock, { force: true }); }
}

/** A `.env` file, written only while Git ignores it, readable only by its owner. */
export function envFileBackend(file: string, ignored: (file: string) => Promise<boolean> = gitIgnores): SecretBackend {
  const read = (): string[] => {
    try { return fs.readFileSync(file, 'utf8').split(/\r?\n/); }
    catch (error) {
      // Only a missing file is empty. Any other failure, such as a file acp
      // may write but not read, would otherwise be overwritten with one line.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw new Error(`acp could not read ${file}, so it did not change it: ${(error as Error).message}`);
    }
  };
  const write = (lines: string[]) => {
    const text = lines.join('\n').replace(/\n*$/, '\n');
    // Written beside it and then moved into place, so a failed write leaves
    // the old file whole.
    const temp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`;
    try {
      fs.writeFileSync(temp, text, { mode: 0o600, flag: 'wx' });
      fs.chmodSync(temp, 0o600);
      fs.renameSync(temp, file);
    } catch (error) {
      fs.rmSync(temp, { force: true });
      throw error;
    }
  };
  const update = (change: (lines: string[]) => string[] | undefined): boolean => withFileLock(file, () => {
    const next = change(read());
    if (!next) return false;
    write(next);
    return true;
  });
  const matches = (line: string, name: string) => line.trim().startsWith(`${name}=`);
  return {
    name: '.env',
    async get(name) {
      const line = read().find(entry => matches(entry, name));
      return line ? line.slice(line.indexOf('=') + 1).trim().replace(/^['"]|['"]$/g, '') || undefined : undefined;
    },
    async set(name, value) {
      if (!(await ignored(file))) throw new Error(`${file} is not ignored by Git, so acp will not write a key to it. Add .env to .gitignore first.`);
      update(lines => [...lines.filter(line => !matches(line, name) && line !== ''), `${name}=${value}`]);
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

export class KeyStore {
  readonly backends: SecretBackend[];
  private readonly env: Record<string, string | undefined>;

  /** Called with each name whose saved value changed, so copies elsewhere can be dropped. */
  private readonly changed: (name: string) => void;

  constructor(options: { backends: SecretBackend[]; env?: Record<string, string | undefined>; changed?: (name: string) => void }) {
    this.backends = options.backends;
    this.env = options.env ?? {};
    this.changed = options.changed ?? (() => {});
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
    return checked(await this.gather(provider));
  }

  private async gather(provider: ApiProvider): Promise<{ key?: string; extra: Record<string, string>; keyName: string }> {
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
      const key = await backend.get(provider.keyEnv);
      if (key) return { key, extra: await readAll(name => backend.get(name)), keyName: provider.keyEnv };
    }
    const key = this.env[provider.keyEnv];
    if (key) return { key, extra: await readAll(async name => this.env[name]), keyName: provider.keyEnv };
    // A local server with no key may still have its settings saved anywhere.
    return { extra: await readAll(name => this.read(name)), keyName: provider.keyEnv };
  }

  async save(provider: ApiProvider, key: string, extra: Record<string, string> = {}): Promise<KeySource> {
    if (!KEY_SHAPE.test(key)) throw new Error('That does not look like an API key: it should be one word with no spaces or quotes.');
    for (const [name, value] of Object.entries(extra)) {
      if (!(provider.extra ?? []).some(setting => setting.env === name) || !NAME_SHAPE.test(name)) throw new Error(`${provider.name} has no setting ${name}.`);
      if (!KEY_SHAPE.test(value)) throw new Error(`${name} should be one word with no spaces or quotes.`);
    }
    const values: Record<string, string> = { [provider.keyEnv]: key, ...extra };
    const names = [provider.keyEnv, ...(provider.extra ?? []).map(setting => setting.env)];
    // The first store that takes the whole set keeps it. A store that fails
    // part way is put back as it was and then cleared of this provider, so
    // an older key there can never shadow the one saved further down.
    let last: unknown;
    for (const backend of this.backends) {
      const before: Record<string, string | undefined> = {};
      for (const name of names) before[name] = await backend.get(name);
      try {
        for (const [name, value] of Object.entries(values)) await backend.set(name, value);
        // A setting not given this time must not survive from an older save.
        for (const name of names) if (!(name in values) && before[name] !== undefined) await backend.remove(name);
        for (const name of names) this.changed(name);
        return backend.name;
      } catch (error) {
        last = error;
        try {
          for (const name of names) if (await backend.get(name) !== undefined) await backend.remove(name);
        } catch {
          throw new Error(`The ${backend.name === 'keychain' ? 'system keychain' : backend.name} did not save the ${provider.name} key, and acp could not clear what it holds for ${provider.name}, so nothing else was changed. Remove it there, then try again.`);
        }
      }
    }
    throw last instanceof Error ? last : new Error('No place to keep the key was found.');
  }

  /**
   * Removes the key and its settings from every store acp writes to. Says
   * which stores held it, which could not remove it, and whether the shell
   * still sets it (acp cannot change that).
   */
  async remove(provider: ApiProvider): Promise<{ removed: KeySource[]; failed: Array<{ source: KeySource; error: string }>; environment: boolean }> {
    const removed: KeySource[] = [];
    const failed: Array<{ source: KeySource; error: string }> = [];
    const names = [provider.keyEnv, ...(provider.extra ?? []).map(setting => setting.env)];
    for (const backend of this.backends) {
      try {
        let any = false;
        for (const name of names) if (await backend.remove(name)) any = true;
        if (any) removed.push(backend.name);
      } catch (error) {
        failed.push({ source: backend.name, error: error instanceof Error ? error.message : String(error) });
      }
    }
    for (const name of names) this.changed(name);
    return { removed, failed, environment: Boolean(this.env[provider.keyEnv]) };
  }

  async describe(): Promise<KeyEntry[]> {
    return Promise.all(API_PROVIDERS.map(async provider => {
      const found = await this.find(provider.keyEnv);
      const extra = await Promise.all((provider.extra ?? []).map(async setting => ({ ...setting, set: Boolean(await this.read(setting.env)) })));
      return { provider, source: found?.source ?? null, masked: found ? mask(found.value) : '', extra };
    }));
  }
}

/** The real store: keychain first, then `<root>/.env`, then the shell's environment. */
export function defaultKeyStore(root: string, env: NodeJS.ProcessEnv = process.env): KeyStore {
  const keychain = keychainBackend();
  // acp's config loader copies .env into the process environment. Those
  // copies are the file's, not the shell's: counted as the shell's, a key
  // removed from .env would still be used until acp restarted.
  const shell = withoutDotEnvCopies(env);
  return new KeyStore({ backends: [...(keychain ? [keychain] : []), envFileBackend(path.join(root, '.env'))], env: shell, changed: name => forgetDotEnvCopy(name, env) });
}
