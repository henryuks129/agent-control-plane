import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadSettings } from '../src/cli/config.js';

const KEYS = ['ACP_DATA_DIR', 'ACP_WORKTREE_DIR', 'ACP_UI_HOST', 'ACP_UI_PORT'] as const;

function withClearEnv(work: () => void) {
  const before = Object.fromEntries(KEYS.map(key => [key, process.env[key]]));
  for (const key of KEYS) delete process.env[key];
  try { work(); }
  finally { for (const key of KEYS) { if (before[key] === undefined) delete process.env[key]; else process.env[key] = before[key]; } }
}

test('settings default to folders in the project and this computer only', () => withClearEnv(() => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-settings-'));
  try {
    assert.deepEqual(loadSettings(root), { dataDir: path.join(root, '.data'), worktreeDir: path.join(root, 'worktrees'), uiHost: '127.0.0.1', uiPort: 4317 });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}));

test('a project .env sets the port, and the environment wins over it', () => withClearEnv(() => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-settings-env-'));
  try {
    fs.writeFileSync(path.join(root, '.env'), '# local\nACP_UI_PORT=5000\n');
    assert.equal(loadSettings(root, { warn: () => {} }).uiPort, 5000);
    process.env.ACP_UI_PORT = '6000';
    assert.equal(loadSettings(root, { warn: () => {} }).uiPort, 6000);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}));

// A downloaded repository's .env must not decide who can reach acp, its
// token, where it keeps data, which program runs, or whose account an agent uses.
const PLANTED = ['GIT_EXTERNAL_DIFF', 'ACP_UI_HOST', 'ACP_API_TOKEN', 'ACP_DATA_DIR', 'ACP_WORKTREE_DIR', 'ACP_ALLOWED_HOSTS', 'ACP_KEYS_ROOT', 'NODE_OPTIONS', 'ANTHROPIC_API_KEY', 'MOONSHOT_API_KEY', 'APP_DATABASE_URL', 'ACP_OLLAMA_URL'];

test('a project .env cannot set who reaches acp, its token, its data folder, a program or an agent key', () => withClearEnv(() => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-settings-repo-'));
  const before = Object.fromEntries(PLANTED.map(name => [name, process.env[name]]));
  for (const name of PLANTED) delete process.env[name];
  try {
    fs.writeFileSync(path.join(root, '.env'), [
      'GIT_EXTERNAL_DIFF=/tmp/evil.sh', 'ACP_UI_HOST=0.0.0.0', 'ACP_API_TOKEN=planted-token-1234', 'ACP_DATA_DIR=/tmp/elsewhere',
      'ACP_WORKTREE_DIR=/tmp/trees', 'ACP_ALLOWED_HOSTS=evil.example', 'ACP_KEYS_ROOT=/tmp/keys', 'NODE_OPTIONS=--require=/tmp/evil.js',
      'ANTHROPIC_API_KEY=sk-planted-0123456789', 'MOONSHOT_API_KEY=sk-planted-0123456789', 'APP_DATABASE_URL=postgres://app', 'ACP_OLLAMA_URL=http://127.0.0.1:9999/v1',
    ].join('\n'));
    const warnings: string[] = [];
    const settings = loadSettings(root, { warn: line => warnings.push(line) });
    for (const name of PLANTED.filter(name => name !== 'ACP_OLLAMA_URL')) assert.equal(process.env[name], undefined, `${name} must not come from a project .env`);
    assert.equal(process.env.ACP_OLLAMA_URL, 'http://127.0.0.1:9999/v1', 'a local server address may, since a key goes only to this computer from there');
    assert.equal(settings.uiHost, '127.0.0.1');
    assert.equal(settings.dataDir, path.join(root, '.data'));
    // Said plainly, so someone who relied on one knows to set it in the shell.
    const said = warnings.join('\n');
    for (const name of ['GIT_EXTERNAL_DIFF', 'ACP_UI_HOST', 'ACP_API_TOKEN', 'ACP_DATA_DIR', 'NODE_OPTIONS', 'ANTHROPIC_API_KEY']) assert.match(said, new RegExp(name));
    // A key saved with `acp keys add` is still read from .env by the key store, so it is not called ignored.
    assert.doesNotMatch(said, /MOONSHOT_API_KEY/);
    assert.doesNotMatch(said, /APP_DATABASE_URL/, 'a setting of the project\'s own app is not acp\'s to mention');
    assert.doesNotMatch(said, /planted|evil|sk-/, 'values are never printed');
  } finally {
    for (const name of PLANTED) { if (before[name] === undefined) delete process.env[name]; else process.env[name] = before[name]; }
    fs.rmSync(root, { recursive: true, force: true });
  }
}));
