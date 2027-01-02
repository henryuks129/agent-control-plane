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

test('settings come from .env, and the environment wins over it', () => withClearEnv(() => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-settings-env-'));
  try {
    fs.writeFileSync(path.join(root, '.env'), '# local\nACP_DATA_DIR=state\nACP_UI_PORT=5000\nACP_UI_HOST="0.0.0.0"\n');
    process.env.ACP_UI_PORT = '6000';
    const settings = loadSettings(root);
    assert.equal(settings.dataDir, path.join(root, 'state'));
    assert.equal(settings.uiHost, '0.0.0.0');
    assert.equal(settings.uiPort, 6000);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}));
