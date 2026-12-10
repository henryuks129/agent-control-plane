// Where API keys are kept: the OS keychain where there is one, otherwise a
// `.env` file that Git ignores. A key is never written to acp's database,
// logs, prompts or Git (AGENTS.md rule 11), and never passed as a program
// argument, because arguments show in the process list to every user.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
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
        return (await exec('/usr/bin/security', ['delete-generic-password', '-s', SERVICE, '-a', name])).code === 0;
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
        return (await exec('secret-tool', ['clear', 'service', SERVICE, 'account', name])).code === 0;
      },
    };
  }
  return undefined;
}

/** True when Git ignores the file, or the folder is not a Git repository. */
export const gitIgnores = async (file: string): Promise<boolean> => {
  const result = await secretExec('git', ['-C', path.dirname(file), 'check-ignore', '-q', path.basename(file)]);
  if (result.missing) return true;
  if (result.code === 0) return true;
  // 128: not a repository, so nothing can commit the file.
  return result.code === 128;
};

/** A `.env` file, written only while Git ignores it, readable only by its owner. */
export function envFileBackend(file: string, ignored: (file: string) => Promise<boolean> = gitIgnores): SecretBackend {
  const read = () => { try { return fs.readFileSync(file, 'utf8').split(/\r?\n/); } catch { return []; } };
  const write = (lines: string[]) => {
    const text = lines.join('\n').replace(/\n*$/, '\n');
    fs.writeFileSync(file, text, { mode: 0o600 });
    fs.chmodSync(file, 0o600);
  };
  const matches = (line: string, name: string) => line.trim().startsWith(`${name}=`);
  return {
    name: '.env',
    async get(name) {
      const line = read().find(entry => matches(entry, name));
      return line ? line.slice(line.indexOf('=') + 1).trim().replace(/^['"]|['"]$/g, '') || undefined : undefined;
    },
    async set(name, value) {
      if (!(await ignored(file))) throw new Error(`${file} is not ignored by Git, so acp will not write a key to it. Add .env to .gitignore first.`);
      write([...read().filter(line => !matches(line, name) && line !== ''), `${name}=${value}`]);
    },
    async remove(name) {
      const lines = read();
      const kept = lines.filter(line => !matches(line, name));
      if (kept.length === lines.length) return false;
      write(kept.filter(line => line !== ''));
      return true;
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

export const mask = (key: string) => (key.length >= 20 ? `••••${key.slice(-4)}` : '••••');

export class KeyStore {
  readonly backends: SecretBackend[];
  private readonly env: Record<string, string | undefined>;

  constructor(options: { backends: SecretBackend[]; env?: Record<string, string | undefined> }) {
    this.backends = options.backends;
    this.env = options.env ?? {};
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

  /** The key and extra settings a provider needs, for one request. */
  async credentials(provider: ApiProvider): Promise<{ key?: string; extra: Record<string, string> }> {
    const extra: Record<string, string> = {};
    for (const setting of provider.extra ?? []) {
      const value = await this.read(setting.env);
      if (value) extra[setting.env] = value;
    }
    return { key: await this.read(provider.keyEnv), extra };
  }

  async save(provider: ApiProvider, key: string, extra: Record<string, string> = {}): Promise<KeySource> {
    if (!KEY_SHAPE.test(key)) throw new Error('That does not look like an API key: it should be one word with no spaces or quotes.');
    for (const [name, value] of Object.entries(extra)) {
      if (!(provider.extra ?? []).some(setting => setting.env === name) || !NAME_SHAPE.test(name)) throw new Error(`${provider.name} has no setting ${name}.`);
      if (!KEY_SHAPE.test(value)) throw new Error(`${name} should be one word with no spaces or quotes.`);
    }
    // The first store that works keeps it; a keychain that fails falls back to .env.
    let last: unknown;
    for (const backend of this.backends) {
      try {
        await backend.set(provider.keyEnv, key);
        for (const [name, value] of Object.entries(extra)) await backend.set(name, value);
        return backend.name;
      } catch (error) { last = error; }
    }
    throw last instanceof Error ? last : new Error('No place to keep the key was found.');
  }

  /** Removes the key from every store acp writes to. Returns false when none held it. */
  async remove(provider: ApiProvider): Promise<boolean> {
    let removed = false;
    for (const backend of this.backends) {
      for (const name of [provider.keyEnv, ...(provider.extra ?? []).map(setting => setting.env)]) {
        if (await backend.remove(name)) removed = true;
      }
    }
    return removed;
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
  return new KeyStore({ backends: [...(keychain ? [keychain] : []), envFileBackend(path.join(root, '.env'))], env });
}
