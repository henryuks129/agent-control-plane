import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { createAppApi } from '../src/app/api.js';
import type { VoiceStatus } from '../src/app/contracts.js';
import { VoiceError } from '../src/voice/engine.js';
import { hintWords } from '../src/voice/hints.js';
import { MAX_RECORDING_SECONDS, wavSeconds } from '../src/voice/recording.js';
import { cleanTranscript, whisperEngine } from '../src/voice/whisper.js';

// The stand-in for the speech program is a script started by its first line, which Windows cannot do.
const posix = { skip: process.platform === 'win32' };

/** A 16 kHz, 16-bit mono WAV of silence. */
function wav(seconds: number, change: (header: Buffer) => void = () => {}): Buffer {
  const data = Math.round(seconds * 16000) * 2;
  const out = Buffer.alloc(44 + data);
  out.write('RIFF', 0); out.writeUInt32LE(36 + data, 4); out.write('WAVEfmt ', 8);
  out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20); out.writeUInt16LE(1, 22);
  out.writeUInt32LE(16000, 24); out.writeUInt32LE(32000, 28); out.writeUInt16LE(2, 32); out.writeUInt16LE(16, 34);
  out.write('data', 36); out.writeUInt32LE(data, 40);
  change(out);
  return out;
}

/** Notes its process id and never ends. A shell script, so it is running well before any limit in these tests. */
const HANG = 'hang';

/** A home folder with a speech program that runs `script`, and a model unless told otherwise. */
function computer(script: string, options: { model?: string | null } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-voice-'));
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  const program = path.join(bin, 'whisper-cli');
  fs.writeFileSync(program, `#!${process.execPath}\nconst fs = require('node:fs');\nconst given = process.argv.slice(2);\nconst args = given.length === 1 && given[0][0] === '@' ? fs.readFileSync(given[0].slice(1), 'utf8').split('\\n') : given;\nconst note = value => fs.writeFileSync(${JSON.stringify(path.join(home, 'seen.json'))}, JSON.stringify(value));\n${script}\n`, { mode: 0o755 });
  if (script === HANG) fs.writeFileSync(program, `#!/bin/sh\necho "{\\"pid\\":$$}" > '${path.join(home, 'seen.json')}'\nexec /bin/sleep 60\n`);
  const models = path.join(home, '.acp', 'models');
  fs.mkdirSync(models, { recursive: true });
  const model = options.model === undefined ? 'ggml-small.en.bin' : options.model;
  if (model) fs.writeFileSync(path.join(models, model), 'model');
  return {
    home, program, models,
    env: { PATH: bin, HOME: home, ACP_API_TOKEN: 'must-not-reach-the-program', OPENAI_API_KEY: 'nor-this' } as NodeJS.ProcessEnv,
    seen: () => JSON.parse(fs.readFileSync(path.join(home, 'seen.json'), 'utf8')),
    remove: () => fs.rmSync(home, { recursive: true, force: true }),
  };
}

// Like the real program since 1.8: with the recording on standard input and no
// name for its output, it takes that name to be "-" too and prints no text.
const SPEAK = `const audio = fs.readFileSync(0); note({ args, given, mode: fs.statSync(given[0].slice(1)).mode & 0o777, bytes: audio.length, env: Object.keys(process.env) }); const of = args.indexOf('-of'); if (of >= 0 && args[of + 1] !== '-') console.log('\\n Hello from acp.\\n');`;
const failure = (status: number, message: RegExp) => (error: unknown) => {
  assert.ok(error instanceof VoiceError, String(error));
  assert.equal(error.status, status);
  assert.match(error.message, message);
  return true;
};
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
// A busy computer can take many seconds to start a program. Still well under the
// minute HANG runs for, so a program that is never ended fails the test.
async function until(check: () => boolean) {
  for (let i = 0; i < 600 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 50));
  assert.ok(check(), 'timed out waiting');
}

// ---- What is installed ----

test('voice is ready when the speech program and a model are found', posix, () => {
  const pc = computer(SPEAK);
  try {
    assert.deepEqual(whisperEngine({ env: pc.env, home: pc.home }).status(), { state: 'ready', model: 'small.en', setup: [] });
  } finally { pc.remove(); }
});

test('with no speech program, the setup steps say how to install it and where a model goes', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-voice-none-'));
  try {
    const mac = whisperEngine({ env: { PATH: home }, home, platform: 'darwin', arch: 'arm64' }).status();
    assert.equal(mac.state, 'no-engine');
    assert.equal(mac.setup[0].command, 'brew install whisper.cpp');
    assert.match(mac.setup[1].text, /\.acp[\\/]models/);
    // Homebrew has no ready-made packages for these, so it would compile for hours.
    const intelMac = whisperEngine({ env: { PATH: home }, home, platform: 'darwin', arch: 'x64' }).status();
    assert.equal(intelMac.setup[0].command, undefined);
    assert.match(intelMac.setup[0].text, /docs\/guides\/voice\.md/);
    const linux = whisperEngine({ env: { PATH: home }, home, platform: 'linux' }).status();
    assert.equal(linux.setup[0].command, undefined);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('with the program but no model, only the model step is left', posix, () => {
  const pc = computer(SPEAK, { model: null });
  try {
    const status = whisperEngine({ env: pc.env, home: pc.home }).status();
    assert.equal(status.state, 'no-model');
    assert.equal(status.setup.length, 1);
  } finally { pc.remove(); }
});

test('settings choose the program and the model, and a wrong path is not replaced by another', posix, () => {
  const pc = computer(SPEAK);
  try {
    const chosen = path.join(pc.home, 'mine.bin');
    fs.writeFileSync(chosen, 'model');
    assert.equal(whisperEngine({ env: { ACP_WHISPER_BIN: pc.program, ACP_WHISPER_MODEL: chosen }, home: pc.home }).status().model, 'mine');
    assert.equal(whisperEngine({ env: { ...pc.env, ACP_WHISPER_MODEL: path.join(pc.home, 'gone.bin') }, home: pc.home }).status().state, 'no-model');
    assert.equal(whisperEngine({ env: { ...pc.env, ACP_WHISPER_BIN: path.join(pc.home, 'gone') }, home: pc.home }).status().state, 'no-engine');
  } finally { pc.remove(); }
});

test('of several models, the one changed last is used', posix, () => {
  const pc = computer(SPEAK);
  try {
    const later = path.join(pc.models, 'ggml-base.bin');
    fs.writeFileSync(later, 'model');
    fs.utimesSync(later, new Date(), new Date(Date.now() + 60_000));
    assert.equal(whisperEngine({ env: pc.env, home: pc.home }).status().model, 'base');
  } finally { pc.remove(); }
});

test('a download that has not finished is not used', posix, () => {
  const pc = computer(SPEAK);
  try {
    const part = path.join(pc.models, 'ggml-base.en.bin.part');
    fs.writeFileSync(part, 'half');
    fs.utimesSync(part, new Date(), new Date(Date.now() + 60_000));
    assert.equal(whisperEngine({ env: pc.env, home: pc.home }).status().model, 'small.en');
  } finally { pc.remove(); }
});

test('the guide downloads a model under another name until it is complete', () => {
  // Git on Windows checks files out with CRLF.
  const guide = fs.readFileSync('docs/guides/voice.md', 'utf8').replaceAll('\r\n', '\n');
  assert.match(guide, /curl -fL -o (\S+\.bin)\.part \S+ \\?\s*&& mv \1\.part \1\n/);
});

// ---- Running it ----

test('the recording goes in on standard input and the words come back', posix, async () => {
  const pc = computer(SPEAK);
  try {
    const audio = wav(1);
    const text = await whisperEngine({ env: pc.env, home: pc.home }).transcribe(audio, { hints: ['CodeRabbit', '$(touch oops); "x"', 'two\nlines'] });
    assert.equal(text, 'Hello from acp.');
    const seen = pc.seen();
    assert.equal(seen.bytes, audio.length);
    // Every option, because one more or less changes what the real program does:
    // without -of it prints nothing, and with -otxt or its like it writes a file.
    // Checked by hand with whisper-cli 1.9.6 and real speech; do that again when this list changes.
    assert.deepEqual(seen.args, ['-m', path.join(pc.models, 'ggml-small.en.bin'), '-f', '-', '-l', 'en', '-nt', '-np', '-of', 'text',
      '--prompt', 'Words used here: CodeRabbit, $(touch oops); "x", two lines.']);
    // Any program on the computer can read a command line, so project words stay off it.
    assert.equal(seen.given.length, 1);
    assert.doesNotMatch(seen.given[0], /CodeRabbit/);
    assert.equal(seen.mode, 0o600);
    assert.equal(fs.existsSync(seen.given[0].slice(1)), false, 'the options are deleted afterwards');
    assert.ok(!seen.env.includes('ACP_API_TOKEN') && !seen.env.includes('OPENAI_API_KEY'), seen.env.join());
  } finally { pc.remove(); }
});

test('a model for every language finds the language itself', posix, async () => {
  const pc = computer(SPEAK, { model: 'ggml-small.bin' });
  try {
    await whisperEngine({ env: pc.env, home: pc.home }).transcribe(wav(1), { hints: [] });
    const { args } = pc.seen();
    assert.equal(args[args.indexOf('-l') + 1], 'auto');
    assert.ok(!args.includes('--prompt'));
  } finally { pc.remove(); }
});

test('the recording never reaches the disk and the options are deleted, even when the program fails', posix, async () => {
  const pc = computer(`note({ files: fs.readdirSync(require('node:path').dirname(given[0].slice(1))) }); fs.readFileSync(0); process.stderr.write('secret words'); process.exit(3);`);
  const temp = path.join(pc.home, 'tmp');
  fs.mkdirSync(temp);
  try {
    const before = fs.readdirSync(pc.home).sort();
    await assert.rejects(whisperEngine({ env: pc.env, home: pc.home, temp }).transcribe(wav(1), { hints: [] }), (error: unknown) => {
      failure(500, /could not open the model/)(error);
      // The program's own output can hold what was said.
      assert.doesNotMatch((error as Error).message, /secret words/);
      return true;
    });
    assert.deepEqual(fs.readdirSync(temp), []);
    assert.deepEqual(pc.seen().files, ['options']);
    assert.deepEqual(fs.readdirSync(pc.home).filter(name => name !== 'seen.json').sort(), before);
  } finally { pc.remove(); }
});

test('a program that exits without reading the recording is an error, not a crash', posix, async () => {
  const pc = computer('process.exit(1);');
  try {
    await assert.rejects(whisperEngine({ env: pc.env, home: pc.home }).transcribe(wav(200), { hints: [] }), failure(500, /stopped with an error/));
  } finally { pc.remove(); }
});

// The answer comes only once the program has ended, so getting one at all shows it was.
test('a program that takes too long is ended', posix, async () => {
  const pc = computer(HANG);
  try {
    await assert.rejects(whisperEngine({ env: pc.env, home: pc.home, timeoutMs: () => 200 }).transcribe(wav(1), { hints: [] }), failure(500, /took too long/));
  } finally { pc.remove(); }
});

test('cancelling ends the program', posix, async () => {
  const pc = computer(HANG);
  try {
    const cancel = new AbortController();
    const running = whisperEngine({ env: pc.env, home: pc.home }).transcribe(wav(1), { hints: [], signal: cancel.signal });
    const refused = assert.rejects(running, failure(499, /cancelled/i));
    await until(() => fs.existsSync(path.join(pc.home, 'seen.json')));
    cancel.abort();
    await refused;
    await until(() => !alive(pc.seen().pid));
  } finally { pc.remove(); }
});

test('one recording at a time, and the next is taken once it ends', posix, async () => {
  const pc = computer(`fs.readFileSync(0); setTimeout(() => console.log('done'), 400);`);
  try {
    const engine = whisperEngine({ env: pc.env, home: pc.home });
    const first = engine.transcribe(wav(1), { hints: [] });
    await assert.rejects(engine.transcribe(wav(1), { hints: [] }), failure(429, /another recording/));
    assert.equal(await first, 'done');
    assert.equal(await engine.transcribe(wav(1), { hints: [] }), 'done');
  } finally { pc.remove(); }
});

test('marks for noise and silence are not words', () => {
  assert.equal(cleanTranscript(' [BLANK_AUDIO]\n'), '');
  assert.equal(cleanTranscript('\n Fix the login\n page. [ Silence ]\n (keyboard clicking)\n'), 'Fix the login page.');
  // Brackets a person could have dictated stay.
  assert.equal(cleanTranscript('Call run (twice) please.'), 'Call run (twice) please.');
});

// ---- The recording ----

test('only the one audio format acp records is taken, up to the limit', () => {
  assert.equal(wavSeconds(wav(2)), 2);
  assert.throws(() => wavSeconds(Buffer.from('not audio')), failure(400, /not a recording/));
  assert.throws(() => wavSeconds(wav(1, header => header.writeUInt32LE(44100, 24))), failure(400, /not a recording/));
  // A length that claims more than was sent.
  assert.throws(() => wavSeconds(wav(1, header => header.writeUInt32LE(9_000_000, 40))), failure(400, /not a recording/));
  // Every byte of the header has one right value; the speech program sees no other.
  for (const at of [4, 16, 28, 32]) assert.throws(() => wavSeconds(wav(1, header => header.writeUInt8(header[at] ^ 1, at))), failure(400, /not a recording/), `byte ${at}`);
  const odd = Buffer.concat([wav(1), Buffer.alloc(1)]);
  odd.writeUInt32LE(odd.length - 8, 4); odd.writeUInt32LE(odd.length - 44, 40);
  assert.throws(() => wavSeconds(odd), failure(400, /not a recording/));
  assert.throws(() => wavSeconds(wav(MAX_RECORDING_SECONDS + 2)), failure(413, /up to 5 minutes/));
});

// ---- Project words ----

test('hints are the unusual words in project memory', () => {
  const words = hintWords('site-home', '# Rules\n\nRead every CodeRabbit comment. Use `acp sync` and WebGL. The plan is in ADR-0008. OpenCode runs too. Then stop.');
  assert.deepEqual(words, ['site-home', 'CodeRabbit', 'acp sync', 'WebGL', 'ADR-0008', 'OpenCode']);
});

test('a name in the middle of a sentence is a hint; the first word of one is not', () => {
  assert.deepEqual(hintWords('demo', 'Always ask Codex first, then Tailscale. Never push.'), ['demo', 'Codex', 'Tailscale']);
});

test('hints never hold addresses or paths', () => {
  const words = hintWords('demo', [
    'We keep the code on GitHub for now.',
    'Ask OpsTeam@example.com or see https://Internal.Example.com/PathName and `src/app/api.ts`.',
    'The old session Ab12Cd34Ef56Gh78 is gone.',
  ].join('\n'));
  assert.deepEqual(words, ['demo', 'GitHub']);
});

test('no password reaches the speech program, however memory writes it', () => {
  for (const text of [
    // Names joined to others, as settings are.
    'DB_PWD=HunterTwo', 'dbPwd: HunterTwo', 'export const dbPwd = HunterTwo', 'The value of DB_PWD is HunterTwo for now.', 'DB_PASS=HunterTwo', 'db admin login: HunterTwo',
    // Under a heading, at any distance and below deeper headings.
    '## Password\nHunterTwo', '## Password\n\nFor the test site use HunterTwo today.\n\nThen also try HunterTwo there.', '## Passwords\n### Staging\nFor the test site use HunterTwo today.', 'Password\n--------\nFor the test site use HunterTwo today.',
    // In a list below a label, first or later, and with text between.
    'Password:\n- CorrectHorse\n- HunterTwo', 'Passwords:\n\n- for the site, CorrectHorse\n- for the test site, HunterTwo\n\nFor the old site it was HunterTwo too.',
    // Above the word that says what it is.
    '- for the test site, HunterTwo\n- these are the passwords',
    // Tables and code.
    '| site | HunterTwo |', '```\nfor the test site use HunterTwo today\n```', '~~~\nfor the test site use HunterTwo today\n~~~',
    '```\n~~~\nfor the test site use HunterTwo today\n```', '````\n```\nfor the test site use HunterTwo today\n````', '```\n```js\nfor the test site use HunterTwo today\n```',
    'The password is HunterTwo.', 'Deploy from the server with ghp_abcdefghijklmnopqrstuvwxyz0123456789 as HunterTwo now.',
  ]) assert.deepEqual(hintWords('demo', text), ['demo'], text);
});

test('a section about passwords does not cost the other sections their hints', () => {
  const memory = '# Notes\n\nWe read every CodeRabbit comment.\n\n## Passwords\n\nFor the test site use HunterTwo today.\n\n## Agents\n\nMost of the work is done in OpenCode.';
  assert.deepEqual(hintWords('demo', memory), ['demo', 'CodeRabbit', 'OpenCode']);
});

test('hints never hold sign-in headers', () => {
  // dXNlcjpwYXNz is "user:pass", made up for this test.
  for (const line of ['Authorization: Basic dXNlcjpwYXNz', 'Send Basic dXNlcjpwYXNz with it', 'use bearer AbCdEfGhIj', 'Proxy-Authorization: Digest QwErTy', 'Cookie: sid=AbCdEf', 'Basic: dXNlcjpwYXNz', 'BASIC=dXNlcjpwYXNz']) {
    assert.deepEqual(hintWords('demo', line), ['demo'], line);
  }
  assert.deepEqual(hintWords('demo', 'The basic plan uses OpenCode.'), ['demo', 'OpenCode']);
});

test('hints never hold a password under another name, or on the line below its label', () => {
  for (const text of ['the pwd is HunterTwo', 'passphrase: CorrectHorse', 'pass code CorrectHorse', 'Password:\nHunterTwo', '**Token:**\n\n```\nHunterTwo\n```']) {
    assert.deepEqual(hintWords('demo', text), ['demo'], text);
  }
});

test('a very long line, or very many lines, do not hold up the server', () => {
  for (const line of ['x'.repeat(400_000), 'aB '.repeat(130_000), '`'.repeat(200_001) + '/', '`' + '/'.repeat(200_000), 'x@'.repeat(100_000), 'a-'.repeat(200_000), 'basic='.repeat(70_000), 'some more text\n'.repeat(400_000)]) {
    const began = performance.now();
    hintWords('demo', line);
    const took = performance.now() - began;
    // Reading the line again for every word took minutes; a busy computer takes a few seconds.
    assert.ok(took < 10_000, `${line.slice(0, 6)}: ${Math.round(took)} ms`);
  }
});

test('the hint list stays short', () => {
  const words = hintWords('demo', Array.from({ length: 400 }, (_, i) => `Word${String.fromCharCode(65 + i % 26)}${'abcdefghij'[i % 10]}x${String.fromCharCode(97 + Math.floor(i / 26))}`).join(' '));
  assert.ok(words.join(', ').length <= 400, String(words.join(', ').length));
});

// ---- Through the app's API ----

async function withApp(pc: ReturnType<typeof computer>, use: (base: string, root: string) => Promise<void>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-voice-app-'));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
  fs.mkdirSync(path.join(root, '.acp'));
  fs.writeFileSync(path.join(root, '.acp', 'knowledge.md'), 'Merge into LaunchPad first.\n');
  const missing = async () => ({ code: null, stdout: '', stderr: '', missing: true });
  const deps = { run: missing, startWorker: () => 1, stopProcess: () => {}, isAlive: () => false };
  const api = createAppApi({ root, worktreeDir: path.join(root, 'w'), dataDir: path.join(root, '.data'), version: '0' }, deps, new Set(), undefined, whisperEngine({ env: pc.env, home: pc.home }));
  const server = http.createServer(async (request, response) => {
    if (!(await api(request, response, new URL(request.url ?? '/', 'http://localhost')))) { response.writeHead(404); response.end(); }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try { await use(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/app/voice`, root); }
  finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
    pc.remove();
  }
}
const send = (url: string, audio: unknown, signal?: AbortSignal) => fetch(url, { method: 'POST', signal, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ audio }) });

test('the app reads the voice status and gets text for a recording, with project words as hints', posix, async () => {
  const pc = computer(SPEAK);
  await withApp(pc, async base => {
    const status = await (await fetch(base)).json() as VoiceStatus;
    assert.deepEqual(status, { state: 'ready', model: 'small.en', setup: [], maxSeconds: 300 });
    const reply = await send(`${base}/transcribe`, wav(1).toString('base64'));
    assert.equal(reply.status, 200);
    assert.deepEqual(await reply.json(), { text: 'Hello from acp.' });
    assert.match(pc.seen().args.join(' '), /LaunchPad/);
  });
});

test('the app refuses audio it cannot use, and says when voice is not set up', posix, async () => {
  const pc = computer(SPEAK, { model: null });
  await withApp(pc, async base => {
    assert.equal((await send(`${base}/transcribe`, 7)).status, 400);
    assert.equal((await send(`${base}/transcribe`, 'aGVsbG8=')).status, 400);
    const long = await send(`${base}/transcribe`, 'A'.repeat(17 * 1024 * 1024));
    assert.equal(long.status, 413);
    assert.match(((await long.json()) as { error: string }).error, /up to 5 minutes/);
    const unready = await send(`${base}/transcribe`, wav(1).toString('base64'));
    assert.equal(unready.status, 409);
    assert.match(((await unready.json()) as { error: string }).error, /model/);
  });
});

test('closing the page ends the speech program', posix, async () => {
  const pc = computer(HANG);
  await withApp(pc, async base => {
    const leave = new AbortController();
    const waiting = assert.rejects(send(`${base}/transcribe`, wav(1).toString('base64'), leave.signal));
    await until(() => fs.existsSync(path.join(pc.home, 'seen.json')));
    leave.abort();
    await waiting;
    await until(() => !alive(pc.seen().pid));
  });
});
