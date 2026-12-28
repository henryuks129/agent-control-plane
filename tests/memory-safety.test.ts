import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findSecrets, redactSecrets, syncProject } from '../src/memory/agents-file.js';
import { initProjectMemory, loadProjectMemory } from '../src/memory/store.js';
import { renderBundle, resolveMemory } from '../src/memory/resolve.js';
import { readCheckpoint, writeCheckpoint } from '../src/memory/local.js';
import { handleMessage } from '../src/mcp/server.js';
import { execFileSync, spawnSync } from 'node:child_process';

// Every value below is made up. Each is put together at run time, so no
// complete key-shaped string sits in the source for a secret scanner to flag.
const FAKE = {
  slack: ['xox' + 'b', '0'.repeat(12), '0'.repeat(13), 'FAKEfakeFAKEfakeFAKEfake'].join('-'),
  google: 'AI' + 'za' + 'Fake'.repeat(8) + 'Fak',
  long: 'fake0' + 'value1'.repeat(4),
  /** A 20-character mixed run. */
  v: 'Fk3' + 'q9Zx'.repeat(4) + 'W',
};

function tempProject(): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'acp-memory-safety-')));
}

function write(root: string, file: string, text: string | Buffer) {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), text);
}

// ---- H3: the shapes the secret check missed ----

test('a key assigned to a name that ends in KEY, TOKEN, SECRET or PASSWORD is found', () => {
  for (const text of [
    `OPENAI_API_KEY=${FAKE.long}`,
    `export AWS_SECRET_ACCESS_KEY="${FAKE.long}"`,
    `SLACK_BOT_TOKEN: ${FAKE.long}`,
    `{ "password": "Fake-pass-123" }`,
    `db:\n  password: 'Fake-pass-123'`,
    `const openaiApiKey = "${FAKE.long}";`,
  ]) assert.deepEqual(findSecrets(text), ['assigned secret'], text);
});

test('Slack and Google keys are found by their shape', () => {
  assert.deepEqual(findSecrets(`use ${FAKE.slack} to post`), ['Slack token']);
  assert.deepEqual(findSecrets(`maps key ${FAKE.google}`), ['Google API key']);
});

test('each newly found shape is also removed, keeping the name it was assigned to', () => {
  const text = [`OPENAI_API_KEY=${FAKE.long}`, `"password": "Fake-pass-123"`, FAKE.slack, FAKE.google].join('\n');
  const cleaned = redactSecrets(text);
  assert.equal(cleaned.count, 4);
  assert.doesNotMatch(cleaned.text, /fake0|Fake-pass|xoxb|AIza/);
  assert.match(cleaned.text, /OPENAI_API_KEY=\[secret removed\]/);
  assert.match(cleaned.text, /"password": "\[secret removed\]"/);
});

test('ordinary code, placeholders, variable references and lock files are not flagged', () => {
  for (const text of [
    'const token = await fetchToken(user);',
    'const tokenizer = new Tokenizer(options);',
    'max_tokens = 4096',
    'passwordHash = bcrypt.hashSync(password, 10)',
    'if (token === expectedToken) return;',
    'token: string;',
    'const label = { password: "Password", hint: "At least 8 characters" };',
    'OPENAI_API_KEY=your-api-key-here',
    'API_KEY=<your-key>',
    'password: "changeme"',
    'AWS_SECRET_ACCESS_KEY=xxxxxxxxxxxxxxxxxxxxxxxx',
    'SECRET_KEY=****************',
    'OPENAI_API_KEY=${OPENAI_API_KEY}',
    'token: ${{ secrets.GITHUB_TOKEN }}',
    'api_key = os.environ["API_KEY"]',
    'const apiKey = process.env.OPENAI_API_KEY;',
    'password: "{{ .Values.dbPassword }}"',
    'SECRET=$SECRET_FROM_VAULT',
    '"node_modules/js-tokens": { "version": "4.0.0", "resolved": "https://registry.npmjs.org/js-tokens/-/js-tokens-4.0.0.tgz", "integrity": "sha512-RdJUflcE3cUzKiMqQgsCu06FPu9UdIJO0beYbPhHN4k6apgJtifcoCtT9bcxOpYBtpD2kCM6Sbzg4CausW/PKQ==" }',
    '"node_modules/@octokit/auth-token": { "version": "2.4.5" }',
  ]) assert.deepEqual(findSecrets(text), [], text);
});

// ---- M3: a failed write never cuts a file short ----

function failingWrites<T>(work: () => T): T {
  const real = fs.writeFileSync;
  // Stands in for a full disk: part of the text lands, then the write fails.
  (fs as { writeFileSync: unknown }).writeFileSync = (file: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, options?: fs.WriteFileOptions) => {
    real(file, typeof data === 'string' ? data.slice(0, 5) : Buffer.from(data.buffer).subarray(0, 5), options);
    throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
  };
  try { return work(); } finally { (fs as { writeFileSync: unknown }).writeFileSync = real; }
}

test('a sync that cannot write leaves AGENTS.md and CLAUDE.md as they were', () => {
  const root = tempProject();
  const mine = '# My rules\n\n' + 'Always run the tests.\n'.repeat(100);
  write(root, '.acp/knowledge.md', 'Ship small changes.\n');
  write(root, 'AGENTS.md', mine);
  write(root, 'CLAUDE.md', '# Claude notes\n');
  assert.throws(() => failingWrites(() => syncProject(root)), /ENOSPC/);
  assert.equal(fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8'), mine);
  assert.equal(fs.readFileSync(path.join(root, 'CLAUDE.md'), 'utf8'), '# Claude notes\n');
});

test('setting up memory that cannot write leaves .gitignore as it was', () => {
  const root = tempProject();
  const mine = 'node_modules/\n'.repeat(200);
  write(root, '.gitignore', mine);
  write(root, '.acp/knowledge.md', 'x\n');
  fs.mkdirSync(path.join(root, '.acp', 'rules'));
  assert.throws(() => failingWrites(() => initProjectMemory(root)), /ENOSPC/);
  assert.equal(fs.readFileSync(path.join(root, '.gitignore'), 'utf8'), mine);
});

// ---- M4: text that is not UTF-8 is kept or refused ----

test('an AGENTS.md that is not UTF-8 is left alone and the sync says why', () => {
  const root = tempProject();
  const latin1 = Buffer.from([0x43, 0x61, 0x66, 0xe9, 0x0a]); // "Café" in Latin-1
  write(root, '.acp/knowledge.md', 'Ship small changes.\n');
  write(root, 'AGENTS.md', latin1);
  const report = syncProject(root);
  assert.match(report.problems.join(' '), /AGENTS\.md.*UTF-8/);
  assert.deepEqual(fs.readFileSync(path.join(root, 'AGENTS.md')), latin1);
});

test('a CLAUDE.md that is not UTF-8 is left alone too', () => {
  const root = tempProject();
  const latin1 = Buffer.from([0x23, 0x20, 0xe9, 0x0a]);
  write(root, '.acp/knowledge.md', 'Ship small changes.\n');
  write(root, 'CLAUDE.md', latin1);
  const report = syncProject(root);
  assert.match(report.problems.join(' '), /CLAUDE\.md.*UTF-8/);
  assert.deepEqual(fs.readFileSync(path.join(root, 'CLAUDE.md')), latin1);
});

test('a .gitignore that is not UTF-8 keeps its bytes when the ignore line is added', () => {
  const root = tempProject();
  const latin1 = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x2f, 0x0a]);
  write(root, '.gitignore', latin1);
  initProjectMemory(root);
  assert.deepEqual(fs.readFileSync(path.join(root, '.gitignore')), Buffer.concat([latin1, Buffer.from('.acp/local/\n')]));
});

// ---- M5: Windows line endings ----

test('with Windows line endings, sync finds its block instead of adding a second one', () => {
  const root = tempProject();
  write(root, '.acp/knowledge.md', 'Ship small changes.\n');
  write(root, 'AGENTS.md', '# Mine\n');
  syncProject(root);
  const agents = path.join(root, 'AGENTS.md');
  fs.writeFileSync(agents, fs.readFileSync(agents, 'utf8').replace(/\n/g, '\r\n'));

  assert.equal(syncProject(root).agents, 'unchanged');
  write(root, '.acp/knowledge.md', 'Ship smaller changes.\n');
  const report = syncProject(root);
  assert.equal(report.agents, 'updated');
  const text = fs.readFileSync(agents, 'utf8');
  assert.equal(text.match(/acp:begin/g)?.length, 1);
  assert.match(text, /Ship smaller changes\./);
  assert.doesNotMatch(text, /[^\r]\n/, 'the file keeps one kind of line ending');
});

// ---- M6: memory files that link outside the project ----

test('a knowledge file that links outside the project is not read, and sync says so', () => {
  const root = tempProject();
  const elsewhere = tempProject();
  fs.writeFileSync(path.join(elsewhere, 'private.md'), 'Private notes from elsewhere.\n');
  fs.mkdirSync(path.join(root, '.acp'));
  fs.symlinkSync(path.join(elsewhere, 'private.md'), path.join(root, '.acp', 'knowledge.md'));
  const memory = loadProjectMemory(root);
  assert.equal(memory.knowledge, '');
  assert.deepEqual(memory.refused, ['.acp/knowledge.md']);
  assert.match(syncProject(root).problems.join(' '), /\.acp\/knowledge\.md is a link, or is in a linked folder/);
});

test('a .acp folder that links outside the project is not read', () => {
  const root = tempProject();
  const elsewhere = tempProject();
  write(elsewhere, 'knowledge.md', 'Private notes from elsewhere.\n');
  write(elsewhere, 'rules/x.md', '---\npaths: [src/**]\n---\nPrivate rule.');
  fs.symlinkSync(elsewhere, path.join(root, '.acp'));
  const memory = loadProjectMemory(root);
  assert.equal(memory.knowledge, '');
  assert.equal(memory.rules.length, 0);
});

test('a rule, or the rules folder, that is a link is not read, even to a file inside the project', () => {
  const root = tempProject();
  const elsewhere = tempProject();
  write(elsewhere, 'secret.md', '---\npaths: [src/**]\n---\nPrivate rule.');
  write(root, 'docs/shared-rule.md', '---\npaths: [docs/**]\n---\nShared rule.');
  write(root, '.acp/rules/own.md', '---\npaths: [src/**]\n---\nOwn rule.');
  fs.symlinkSync(path.join(elsewhere, 'secret.md'), path.join(root, '.acp', 'rules', 'outside.md'));
  fs.symlinkSync(path.join(root, 'docs', 'shared-rule.md'), path.join(root, '.acp', 'rules', 'inside.md'));
  const memory = loadProjectMemory(root);
  assert.deepEqual(memory.rules.map(rule => rule.name), ['own']);
  assert.deepEqual(memory.refused, ['.acp/rules/inside.md', '.acp/rules/outside.md']);

  const other = tempProject();
  fs.mkdirSync(path.join(other, '.acp'));
  fs.symlinkSync(elsewhere, path.join(other, '.acp', 'rules'));
  assert.equal(loadProjectMemory(other).rules.length, 0);
});

test('a knowledge file linked to an ignored file inside the project is not read', () => {
  const root = tempProject();
  write(root, 'private-settings', 'Private settings.\n');
  fs.mkdirSync(path.join(root, '.acp'));
  fs.symlinkSync(path.join('..', 'private-settings'), path.join(root, '.acp', 'knowledge.md'));
  const memory = loadProjectMemory(root);
  assert.equal(memory.knowledge, '');
  assert.deepEqual(memory.refused, ['.acp/knowledge.md']);
});

test('a project reached through a linked parent folder still reads its own memory', () => {
  const real = tempProject();
  write(real, '.acp/knowledge.md', 'Ship small changes.\n');
  const linkedParent = path.join(tempProject(), 'link');
  fs.symlinkSync(real, linkedParent);
  assert.equal(loadProjectMemory(linkedParent).knowledge, 'Ship small changes.');
});

test('a bare value with key characters is found', () => {
  assert.deepEqual(findSecrets('token=abcd/efghijklmnopqrstuv'), ['assigned secret']);
});


// ---- Review: secret check coverage ----

test('a quoted password with spaces or the other quote inside is found and removed whole', () => {
  for (const text of [`password = "Fake pass 123!"`, `password = "Fake'pass'123"`, `"password": 'Fake "pass" 123'`]) {
    assert.deepEqual(findSecrets(text), ['assigned secret'], text);
    assert.doesNotMatch(redactSecrets(text).text, /Fake/, text);
  }
  // Prose in a quoted label is still not a password.
  assert.deepEqual(findSecrets('error: { password: "Password must be at least 8 characters" }'), []);
});

test('only recognisable placeholders are exempt, not a key that happens to hold the same letters', () => {
  for (const text of [`token = "fakeSample0Key1Value2"`, `API_KEY=yourFake0Key1Value2Long`, `secret: "Fake0Example1Value2X"`]) {
    assert.deepEqual(findSecrets(text), ['assigned secret'], text);
  }
  for (const text of ['token = "your-token-here"', 'API_KEY=<your api key>', 'password: "changeme"', 'secret: "REPLACE_WITH_YOUR_SECRET"', 'token: "xxxxxxxxxxxxxxxx"']) {
    assert.deepEqual(findSecrets(text), [], text);
  }
});

test('a long assigned value is found whatever its letters, as before', () => {
  assert.deepEqual(findSecrets('API_KEY=abcdefghijklmnopqrstuvwx'), ['assigned secret']);
  assert.deepEqual(findSecrets('"password": "abcdefghijklmnopq"'), ['assigned secret']);
});

// ---- Review: sync ----

test('knowledge saved with Windows line endings syncs once and then stays unchanged', () => {
  const root = tempProject();
  write(root, '.acp/knowledge.md', '# Rules\r\nShip small changes.\r\n\r\nKeep it short.\r\n');
  assert.deepEqual(syncProject(root).problems, []);
  const again = syncProject(root);
  assert.deepEqual(again.problems, []);
  assert.equal(again.agents, 'unchanged');
  assert.equal(syncProject(root, { check: true }).agents, 'unchanged');
});

test('a block an older sync hashed with Windows line endings is still its own, not a hand edit', () => {
  const root = tempProject();
  const summary = '## Project memory (managed by ACP)\r\n\r\nOld text.';
  const hash = createHash('sha256').update(summary, 'utf8').digest('hex').slice(0, 12);
  write(root, 'AGENTS.md', `<!-- acp:begin sha256=${hash} generated -->\n${summary}\n<!-- acp:end -->\n`);
  write(root, '.acp/knowledge.md', 'New text.\n');
  const report = syncProject(root);
  assert.deepEqual(report.problems, []);
  assert.equal(report.agents, 'updated');
  assert.match(fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8'), /New text\./);
});

const asRoot = process.getuid?.() === 0;

test('an AGENTS.md or CLAUDE.md that cannot be read is not replaced, and the sync says so', { skip: asRoot || process.platform === 'win32' }, () => {
  for (const name of ['AGENTS.md', 'CLAUDE.md']) {
    const root = tempProject();
    write(root, '.acp/knowledge.md', 'Ship small changes.\n');
    write(root, name, '# Mine, keep it\n');
    fs.chmodSync(path.join(root, name), 0o200);
    const report = syncProject(root);
    fs.chmodSync(path.join(root, name), 0o600);
    assert.equal(fs.readFileSync(path.join(root, name), 'utf8'), '# Mine, keep it\n', name);
    assert.match(report.problems.join(' '), new RegExp(`${name.replace('.', '\\.')} could not be read`), name);
    assert.doesNotMatch(report.problems.join(' '), /UTF-8/, name);
  }
});

test('a write refused because the file is a link is not reported as done', () => {
  const root = tempProject();
  write(root, '.acp/knowledge.md', 'Ship small changes.\n');
  fs.symlinkSync(path.join(root, 'nowhere.md'), path.join(root, 'AGENTS.md'));
  fs.symlinkSync(path.join(root, 'nowhere-either.md'), path.join(root, 'CLAUDE.md'));
  const report = syncProject(root);
  assert.equal(report.agents, 'refused');
  assert.equal(report.claude, 'refused');
});

test('sync keeps a byte order mark at the start of AGENTS.md and CLAUDE.md', () => {
  const root = tempProject();
  write(root, '.acp/knowledge.md', 'Ship small changes.\n');
  write(root, 'AGENTS.md', '\uFEFF# Mine\n');
  write(root, 'CLAUDE.md', '\uFEFF# Claude notes\n');
  syncProject(root);
  for (const name of ['AGENTS.md', 'CLAUDE.md']) assert.deepEqual([...fs.readFileSync(path.join(root, name)).subarray(0, 3)], [0xef, 0xbb, 0xbf], name);
});

// ---- Review: links and the ignore rule ----

test('a file whose name starts with two dots is inside the project, not above it', () => {
  const root = tempProject();
  write(root, '.acp/..notes.md', 'x');
  write(root, '.acp/knowledge.md', 'Notes kept here.\n');
  write(root, '.acp/rules/..rule.md', '---\npaths: [src/**]\n---\nA rule.');
  const memory = loadProjectMemory(root);
  assert.equal(memory.knowledge, 'Notes kept here.');
  assert.deepEqual(memory.rules.map(rule => rule.name), ['..rule']);
  assert.equal(memory.refused, undefined);
});

test('a .gitignore line that only looks like the ignore rule in Latin-1 does not count', () => {
  const root = tempProject();
  write(root, '.gitignore', Buffer.concat([Buffer.from([0xa0]), Buffer.from('.acp/local/\n')]));
  assert.ok(initProjectMemory(root).includes('.gitignore'));
});

test('a .gitignore that starts with a byte order mark and already has the rule is not changed', () => {
  const root = tempProject();
  write(root, '.gitignore', '\uFEFF.acp/local/\n');
  initProjectMemory(root);
  assert.equal(fs.readFileSync(path.join(root, '.gitignore'), 'utf8'), '\uFEFF.acp/local/\n');
});

function gitProject(): string {
  const root = tempProject();
  execFileSync('git', ['init', '-q'], { cwd: root });
  return root;
}
const ignored = (root: string, file: string) => spawnSync('git', ['check-ignore', '-q', file], { cwd: root }).status === 0;

test('with a linked .gitignore, setup leaves it alone and still keeps .acp/local out of Git', () => {
  const root = gitProject();
  const shared = path.join(tempProject(), 'shared-ignore');
  fs.writeFileSync(shared, 'node_modules/\n');
  fs.symlinkSync(shared, path.join(root, '.gitignore'));
  assert.doesNotThrow(() => initProjectMemory(root));
  assert.equal(fs.readFileSync(shared, 'utf8'), 'node_modules/\n');
  assert.ok(ignored(root, '.acp/local/checkpoints/task.md'));
});

test('a checkpoint is never written where Git would pick it up', () => {
  const root = gitProject();
  writeCheckpoint(root, { task: 'task one', done: 'Halfway.', next: 'The rest.' });
  assert.ok(ignored(root, '.acp/local/checkpoints/task-one.md'));
});

test('memory left out because it links outside the project is named in what agents receive', () => {
  const root = tempProject();
  const elsewhere = tempProject();
  write(elsewhere, 'secret.md', '---\npaths: [src/**]\n---\nPrivate rule.');
  write(root, '.acp/knowledge.md', 'Ship small changes.\n');
  fs.mkdirSync(path.join(root, '.acp', 'rules'));
  fs.symlinkSync(path.join(elsewhere, 'secret.md'), path.join(root, '.acp', 'rules', 'outside.md'));
  const bundle = resolveMemory({ project: loadProjectMemory(root), files: ['src/a.ts'] });
  assert.deepEqual(bundle.refused, ['.acp/rules/outside.md']);
  const text = renderBundle(bundle);
  assert.match(text, /left out because each is a link, or is in a linked folder: \.acp\/rules\/outside\.md/);
  assert.doesNotMatch(text, /Private rule/);
});

// ---- One table for every pattern, so a fix to one shape cannot quietly undo another ----

const CAUGHT: string[] = [
  `OPENAI_API_KEY=${FAKE.long}`,
  `export AWS_SECRET_ACCESS_KEY="${FAKE.long}"`,
  `SLACK_BOT_TOKEN: ${FAKE.long}`,
  `const openaiApiKey = "${FAKE.long}";`,
  '{ "password": "Fake-pass-123" }',
  "db:\n  password: 'Fake-pass-123'",
  'password = "Fake pass 123!"',
  `password = "Fake'pass'123"`,
  'token = "fakeSample0Key1Value2"',
  'API_KEY=yourFake0Key1Value2Long',
  'API_KEY=abcdefghijklmnopqrstuvwx',
  '"password": "abcdefghijklmnopq"',
  'token=abcd/efghijklmnopqrstuv',
  `use ${FAKE.slack} to post`,
  `maps key ${FAKE.google}`,
  'ghp_' + 'Fake'.repeat(9),
  'sk-' + 'Fake0'.repeat(5),
  `$api_key="${FAKE.v}"`,
  // A value followed by a bracket is still a value when it looks like a key.
  `password=${FAKE.v}(`,
  `password=${FAKE.v}[`,
  // JSON inside a string, as logs and chats quote it.
  `{\\"api_key\\":\\"${FAKE.v}\\"}`,
  // A name after $ (PHP, PowerShell, Perl).
  `$password = '${FAKE.v}';`,
  `$password = "${FAKE.v}"`,
  // A quote with no end: a log or chat line cut off.
  `password="${FAKE.v}`,
  `token='${FAKE.v}`,
  // Values that only start like a reference.
  '"password": "$ecretPassw0rd!"',
  'password = "$2b$10$' + FAKE.v + '"',
  `password = "...${FAKE.v}"`,
  `password = "{{${FAKE.v}"`,
  // A value in backticks.
  'password = `' + FAKE.v + '`',
];

const CLEAN: string[] = [
  'Use the helper in src/auth to hash passwords.',
  'const token = await fetchToken(user);',
  'const tokenizer = new Tokenizer(options);',
  'max_tokens = 4096',
  'passwordHash = bcrypt.hashSync(password, 10)',
  'if (token === expectedToken) return;',
  'token: string;',
  'const label = { password: "Password", hint: "At least 8 characters" };',
  'error: { password: "Password must be at least 8 characters" }',
  'OPENAI_API_KEY=your-api-key-here',
  'token = "your-token-here"',
  'secret: "REPLACE_WITH_YOUR_SECRET"',
  'API_KEY=<your-key>',
  'password: "changeme"',
  'AWS_SECRET_ACCESS_KEY=xxxxxxxxxxxxxxxxxxxxxxxx',
  'SECRET_KEY=****************',
  'OPENAI_API_KEY=${OPENAI_API_KEY}',
  'token: ${{ secrets.GITHUB_TOKEN }}',
  'api_key = os.environ["API_KEY"]',
  'const apiKey = process.env.OPENAI_API_KEY;',
  'password: "{{ .Values.dbPassword }}"',
  'SECRET=$SECRET_FROM_VAULT',
  '"password": "${DB_PASSWORD}"',
  '"password": "$DB_PASSWORD"',
  // $ and a name is a variable, as in a shell or PHP, so this reads as one too.
  '"password": "$ecretPassw0rd"',
  '"token": "{{ secrets.TOKEN }}"',
  'password = "%(db_password)s"',
  'password = "#{db_password}"',
  'password = "..."',
  '"password": "your-password-here"',
  'const token = fetchTokenFromServer(user);',
  'passwordHash: "abc12345"',
  '# PWD: /home/someone/projects/app',
  '"node_modules/js-tokens": { "version": "4.0.0", "integrity": "sha512-RdJUflcE3cUzKiMqQgsCu06FPu9UdIJO0beYbPhHN4k6apgJtifcoCtT9bcxOpYBtpD2kCM6Sbzg4CausW/PKQ==" }',
];

test('the table: every made-up secret is caught and removed, and no ordinary line is flagged', () => {
  for (const text of CAUGHT) {
    assert.notDeepEqual(findSecrets(text), [], `missed: ${text}`);
    assert.ok(redactSecrets(text).count > 0, `not removed: ${text}`);
  }
  for (const text of CLEAN) assert.deepEqual(findSecrets(text), [], `false alarm: ${text}`);
});

test('a very long line is checked quickly', () => {
  const line = [
    'token'.repeat(20_000),
    `password = "${'a '.repeat(20_000)}`,
    `${'x_'.repeat(20_000)}token = "${"'".repeat(20_000)}`,
    'api_key='.repeat(5_000),
  ].join(' ');
  const started = performance.now();
  findSecrets(line);
  redactSecrets(line);
  assert.ok(performance.now() - started < 2000, `took ${Math.round(performance.now() - started)} ms`);
});


test('a quoted value runs past an escaped quote and is removed whole', () => {
  const text = 'password="abcdefgh1\\"restOfIt99"';
  assert.deepEqual(findSecrets(text), ['assigned secret']);
  assert.equal(redactSecrets(text).text, 'password="[secret removed]"');
});

// The assignment pattern the check used before this change. Every line it
// caught must still be caught, so coverage cannot quietly shrink again.
const OLD_ASSIGNED = /\b(?:api[_-]?key|secret|token|password|passwd)\b\s*[:=]\s*["']?[A-Za-z0-9_\-/+=]{16,}/i;

test('every assignment the earlier check caught is still caught', () => {
  const names = ['api_key', 'apikey', 'api-key', 'API_KEY', 'secret', 'token', 'Token', 'password', 'passwd'];
  const separators = ['=', ':', ' = ', ': '];
  const values = [FAKE.v, 'abcdefghijklmnopqrst', 'abcd/efgh+ijkl=mnop', 'a1-b2_c3-d4_e5-f6-g7', '0123456789012345'];
  const starts = ['', '$', 'export ', '  ', '{ "'];
  let checked = 0;
  for (const name of names) for (const separator of separators) for (const value of values) for (const start of starts) {
    for (const [open, close] of [['', ''], ['"', '"'], ["'", "'"], ['"', ''], ["'", '']]) {
      const text = `${start}${name}${start === '{ "' ? '"' : ''}${separator}${open}${value}${close}`;
      if (!OLD_ASSIGNED.test(text)) continue;
      checked++;
      assert.notDeepEqual(findSecrets(text), [], `no longer caught: ${text}`);
    }
  }
  assert.ok(checked > 500, `only ${checked} lines checked`);
});


test('a dotted value is removed whole, not only its first part', () => {
  const text = `token=${FAKE.v}.${FAKE.v}.${FAKE.v}`;
  assert.equal(redactSecrets(text).text, 'token=[secret removed]');
});

// ---- Review: every way agents read memory goes through the same check ----

test('memory_search does not return memory files that are links', () => {
  const root = tempProject();
  const elsewhere = tempProject();
  write(elsewhere, 'private.md', 'private words from elsewhere\n');
  fs.mkdirSync(path.join(root, '.acp', 'rules'), { recursive: true });
  fs.symlinkSync(path.join(elsewhere, 'private.md'), path.join(root, '.acp', 'knowledge.md'));
  fs.symlinkSync(path.join(elsewhere, 'private.md'), path.join(root, '.acp', 'rules', 'x.md'));
  const answer = handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'memory_search', arguments: { query: 'private words' } } }, { root, dataDir: tempProject() });
  assert.doesNotMatch(JSON.stringify(answer), /private words from elsewhere/);
});

test('a checkpoint is not written through a linked .acp/local, nor read through a linked file', () => {
  const root = tempProject();
  const elsewhere = tempProject();
  fs.mkdirSync(path.join(root, '.acp'));
  fs.symlinkSync(elsewhere, path.join(root, '.acp', 'local'));
  assert.throws(() => writeCheckpoint(root, { task: 'task one', done: 'Halfway.', next: 'The rest.' }), /link/);
  assert.deepEqual(fs.readdirSync(elsewhere), []);

  const other = tempProject();
  write(elsewhere, 'private.md', 'Private.\n');
  fs.mkdirSync(path.join(other, '.acp', 'local', 'checkpoints'), { recursive: true });
  fs.symlinkSync(path.join(elsewhere, 'private.md'), path.join(other, '.acp', 'local', 'checkpoints', 'task-two.md'));
  assert.equal(readCheckpoint(other, 'task two'), null);
});


test('setup does not create the knowledge file where a dangling link points', () => {
  const root = tempProject();
  const elsewhere = tempProject();
  fs.mkdirSync(path.join(root, '.acp'));
  fs.symlinkSync(path.join(elsewhere, 'made-by-acp.md'), path.join(root, '.acp', 'knowledge.md'));
  assert.throws(() => initProjectMemory(root), /link/);
  assert.equal(fs.existsSync(path.join(elsewhere, 'made-by-acp.md')), false);
});
