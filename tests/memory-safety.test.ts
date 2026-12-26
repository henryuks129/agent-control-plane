import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findSecrets, redactSecrets, syncProject } from '../src/memory/agents-file.js';
import { initProjectMemory, loadProjectMemory } from '../src/memory/store.js';

// Every value below is made up. Each is put together at run time, so no
// complete key-shaped string sits in the source for a secret scanner to flag.
const FAKE = {
  slack: ['xox' + 'b', '0'.repeat(12), '0'.repeat(13), 'FAKEfakeFAKEfakeFAKEfake'].join('-'),
  google: 'AI' + 'za' + 'Fake'.repeat(8) + 'Fak',
  long: 'fake0' + 'value1'.repeat(4),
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
  assert.match(syncProject(root).problems.join(' '), /\.acp\/knowledge\.md.*outside/);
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

test('a rule, or the rules folder, that links outside the project is not read; one inside it is', () => {
  const root = tempProject();
  const elsewhere = tempProject();
  write(elsewhere, 'secret.md', '---\npaths: [src/**]\n---\nPrivate rule.');
  write(root, 'docs/shared-rule.md', '---\npaths: [docs/**]\n---\nShared rule.');
  fs.mkdirSync(path.join(root, '.acp', 'rules'), { recursive: true });
  fs.symlinkSync(path.join(elsewhere, 'secret.md'), path.join(root, '.acp', 'rules', 'outside.md'));
  fs.symlinkSync(path.join(root, 'docs', 'shared-rule.md'), path.join(root, '.acp', 'rules', 'inside.md'));
  const memory = loadProjectMemory(root);
  assert.deepEqual(memory.rules.map(rule => rule.name), ['inside']);
  assert.deepEqual(memory.refused, ['.acp/rules/outside.md']);

  const other = tempProject();
  fs.mkdirSync(path.join(other, '.acp'));
  fs.symlinkSync(elsewhere, path.join(other, '.acp', 'rules'));
  assert.equal(loadProjectMemory(other).rules.length, 0);
});

test('a project reached through a linked parent folder still reads its own memory', () => {
  const real = tempProject();
  write(real, '.acp/knowledge.md', 'Ship small changes.\n');
  const linkedParent = path.join(tempProject(), 'link');
  fs.symlinkSync(real, linkedParent);
  assert.equal(loadProjectMemory(linkedParent).knowledge, 'Ship small changes.');
});

test('a bare value with key characters is found, a file path is not', () => {
  assert.deepEqual(findSecrets('token=abcd/efghijklmnopqrstuv'), ['assigned secret']);
  assert.deepEqual(findSecrets('secret: /etc/secrets/database'), []);
  assert.deepEqual(findSecrets('token: someLongVariableName,'), []);
});
