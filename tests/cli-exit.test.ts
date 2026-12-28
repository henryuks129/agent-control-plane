import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// The desktop app runs acp's CLI in its main process for `mcp` and
// `sessions:work`, where process.exit does not stop the script at once.
// Nothing after the command's own branch may then run or print.
for (const [what, args] of [['mcp', ['mcp']], ['a session worker', ['sessions:work', 's-abc12345']]] as const) {
  test(`${what} stops at its own exit, even where exit returns`, () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-exit-'));
    spawnSync('git', ['init', '-q'], { cwd: root });
    const result = spawnSync(process.execPath, ['--import', pathToFileURL(path.resolve('tests/fixtures/returning-exit.mjs')).href, path.resolve('dist/src/cli/main.js'), ...args], {
      cwd: root, input: '', encoding: 'utf8', timeout: 20_000, env: { ...process.env, ACP_DATA_DIR: path.join(root, '.data') },
    });
    assert.doesNotMatch(result.stdout, /Commands:/, 'the command list is not printed after it');
    assert.deepEqual(result.stderr.split('\n').filter(line => line.startsWith('EXIT ')), ['EXIT 0'], 'one exit, with its own code');
  });
}
