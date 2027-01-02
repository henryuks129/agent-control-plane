import test from 'node:test';
import assert from 'node:assert/strict';
import { wavSeconds } from '../src/voice/recording.js';
import type { VoiceStatus } from '../src/app/contracts.js';
import { insertAt, loudness, toWav } from '../web/src/voice/audio.js';
import { openMic } from '../web/src/voice/mic.js';
import { createRecorder, isBusy, type Mic, type RecorderDeps } from '../web/src/voice/recorder.js';
import { setSilenceSeconds, silenceSeconds } from '../web/src/voice/settings.js';
import { canSend } from '../web/src/components/can-send.js';

const READY: VoiceStatus = { state: 'ready', model: 'small.en', setup: [], maxSeconds: 300 };
const RATE = 16000;

/** A microphone, a clock and a server the test controls. */
function setup(change: Partial<RecorderDeps> = {}) {
  let now = 0;
  let plugged = true;
  const mics: Array<Mic & { level: number; open: boolean; startedAt: number; onLost: () => void }> = [];
  const sent: Array<{ seconds: number; signal: AbortSignal }> = [];
  const inserted: string[] = [];
  const recorder = createRecorder({
    unsupported: () => null,
    status: async () => READY,
    openMic: async onLost => {
      if (!plugged) throw named('NotFoundError');
      const mic = {
        level: 0, open: true, startedAt: now, onLost,
        loudness: () => mic.level,
        finish: async () => { mic.open = false; return new Float32Array(Math.round((now - mic.startedAt) / 1000 * RATE)); },
        release: () => { mic.open = false; },
      };
      mics.push(mic);
      return mic;
    },
    transcribe: async (wav, signal) => { sent.push({ seconds: wavSeconds(Buffer.from(wav)), signal }); return 'hello there'; },
    insert: text => inserted.push(text),
    silenceSeconds: () => 70,
    now: () => now,
    ...change,
  });
  return {
    recorder, mics, sent, inserted,
    unplug: () => { plugged = false; },
    /** Lets time pass at one loudness, looking at the microphone ten times a second. */
    pass: async (seconds: number, level: number) => {
      for (let i = 0; i < Math.round(seconds * 10); i++) {
        const mic = mics.at(-1);
        if (mic) mic.level = level;
        now += 100;
        recorder.tick();
      }
      await new Promise(resolve => setImmediate(resolve));
    },
  };
}
const TALK = 0.1;
const HUSH = 0.001;
const named = (name: string) => Object.assign(new Error('from the browser'), { name });

test('click to start, click to stop: the words are inserted, never sent', async () => {
  const s = setup();
  await s.recorder.toggle();
  assert.equal(s.recorder.state().phase, 'listening');
  await s.pass(1, HUSH);
  await s.pass(3, TALK);
  const state = s.recorder.state();
  assert.ok(state.phase === 'listening' && state.seconds === 4 && state.level > 0.5, JSON.stringify(state));
  const writing = s.recorder.toggle();
  assert.equal(s.mics[0].open, false);
  await writing;
  assert.deepEqual(s.inserted, ['hello there']);
  assert.equal(s.sent[0].seconds, 4);
  assert.deepEqual(s.recorder.state(), { phase: 'idle', notice: null });
});

test('a recording thrown away does not hold up the next one', async () => {
  let slow = true;
  const s = setup({ openMic: async () => ({ loudness: () => (slow ? TALK : HUSH), release: () => {}, finish: () => new Promise(() => {}) }) });
  await s.recorder.toggle();
  await s.pass(3, TALK);
  void s.recorder.toggle();
  s.recorder.cancel();
  slow = false;
  await s.recorder.toggle();
  await s.pass(3, HUSH);
  void s.recorder.toggle();
  await new Promise(resolve => setImmediate(resolve));
  const state = s.recorder.state();
  assert.ok(state.phase === 'idle' && /did not hear/.test(state.notice?.text ?? ''), JSON.stringify(state));
});

test('cancel while listening lets the microphone go and sends nothing', async () => {
  const s = setup();
  await s.recorder.toggle();
  await s.pass(3, TALK);
  s.recorder.cancel();
  assert.equal(s.mics[0].open, false);
  assert.deepEqual(s.recorder.state(), { phase: 'idle', notice: null });
  await s.pass(1, TALK);
  assert.deepEqual([s.sent.length, s.inserted.length], [0, 0]);
});

test('cancel while the permission question is open releases a microphone that opens later', async () => {
  let allow!: (mic: Mic) => void;
  const s = setup({ openMic: () => new Promise(resolve => { allow = resolve; }) });
  const starting = s.recorder.toggle();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(s.recorder.state().phase, 'starting');
  s.recorder.cancel();
  let released = false;
  allow({ loudness: () => 0, finish: async () => new Float32Array(), release: () => { released = true; } });
  await starting;
  assert.equal(released, true);
  assert.equal(s.recorder.state().phase, 'idle');
});

test('cancel while the text is being made stops the request and inserts nothing', async () => {
  let answer!: (text: string) => void;
  let signal!: AbortSignal;
  const s = setup({ transcribe: (_wav, given) => { signal = given; return new Promise(resolve => { answer = resolve; }); } });
  await s.recorder.toggle();
  await s.pass(2, TALK);
  const writing = s.recorder.toggle();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(s.recorder.state().phase, 'writing');
  s.recorder.cancel();
  assert.equal(signal.aborted, true);
  answer('too late');
  await writing;
  assert.deepEqual(s.inserted, []);
  assert.deepEqual(s.recorder.state(), { phase: 'idle', notice: null });
});

test('a kept part is a copy, so the silence after it can be freed', async () => {
  let whole!: Float32Array;
  const heard: number[] = [];
  const s = setup({
    openMic: async () => ({ loudness: () => level, release: () => {}, finish: async () => { whole = new Float32Array(90 * RATE).fill(0.5); return whole; } }),
    transcribe: async wav => { heard.push(Buffer.from(wav).readInt16LE(44)); return 'hello'; },
  });
  let level = TALK;
  await s.recorder.toggle();
  await s.pass(3, TALK);
  level = HUSH;
  await s.pass(71, HUSH);
  assert.equal(s.recorder.state().phase, 'asking');
  whole.fill(0);
  await s.recorder.stop();
  assert.ok(heard[0] > 10_000, `still shares the whole recording: ${heard[0]}`);
});

test('acp asks after one minute of silence unless the person chose another length', () => {
  const saved = new Map<string, string>();
  const before = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => void saved.set(key, value) } });
  try {
    assert.equal(silenceSeconds(), 60);
    setSilenceSeconds(120);
    assert.equal(silenceSeconds(), 120);
    // A length that is no longer offered goes back to one minute.
    setSilenceSeconds(70);
    assert.equal(silenceSeconds(), 60);
  } finally {
    if (before) Object.defineProperty(globalThis, 'localStorage', before); else delete (globalThis as { localStorage?: unknown }).localStorage;
  }
});

test('after the chosen silence it stops listening and asks', async () => {
  const s = setup();
  await s.recorder.toggle();
  await s.pass(5, TALK);
  await s.pass(69, HUSH);
  assert.equal(s.recorder.state().phase, 'listening');
  await s.pass(1.5, HUSH);
  assert.deepEqual(s.recorder.state(), { phase: 'asking', heard: true });
  assert.equal(s.mics[0].open, false, 'the microphone is off while it asks');
  assert.equal(s.sent.length, 0);
});

test('Continue keeps what was said, without the long silence', async () => {
  const s = setup();
  await s.recorder.toggle();
  await s.pass(5, TALK);
  await s.pass(71, HUSH);
  await s.recorder.resume();
  assert.equal(s.mics.length, 2);
  const listening = s.recorder.state();
  assert.ok(listening.phase === 'listening' && listening.seconds < 10, 'dropped silence does not count towards the limit');
  await s.pass(3, TALK);
  await s.recorder.toggle();
  // 5 s and 3 s of talking, and the 2 s kept after the first part.
  assert.ok(Math.abs(s.sent[0].seconds - 10) < 0.3, String(s.sent[0].seconds));
  assert.deepEqual(s.inserted, ['hello there']);
});

test('when asked, the person can use what was said instead', async () => {
  const s = setup();
  await s.recorder.toggle();
  await s.pass(5, TALK);
  await s.pass(71, HUSH);
  await s.recorder.stop();
  assert.deepEqual(s.inserted, ['hello there']);
});

test('if the microphone cannot open again, what was said is still there', async () => {
  const s = setup();
  await s.recorder.toggle();
  await s.pass(5, TALK);
  await s.pass(71, HUSH);
  s.unplug();
  assert.equal(s.recorder.state().phase, 'asking');
  await s.recorder.resume();
  const state = s.recorder.state();
  assert.ok(state.phase === 'asking' && /No microphone/.test(state.problem ?? ''), JSON.stringify(state));
  await s.recorder.stop();
  assert.deepEqual(s.inserted, ['hello there']);
});

test('the silence limit is the one in the settings', async () => {
  const s = setup({ silenceSeconds: () => 30 });
  await s.recorder.toggle();
  await s.pass(1, TALK);
  await s.pass(31, HUSH);
  assert.equal(s.recorder.state().phase, 'asking');
});

test('a steady hum is silence; a voice above it is not', async () => {
  const s = setup();
  await s.recorder.toggle();
  await s.pass(40, 0.015);
  await s.pass(1, 0.12);
  await s.pass(40, 0.015);
  assert.equal(s.recorder.state().phase, 'listening');
  await s.pass(32, 0.015);
  assert.equal(s.recorder.state().phase, 'asking');
});

test('a quiet voice counts from the first word', async () => {
  const s = setup();
  await s.recorder.toggle();
  await s.pass(3, 0.035);
  await s.recorder.toggle();
  assert.equal(s.sent.length, 1);
});

test('a silent recording is not sent: speech engines make up words for silence', async () => {
  const s = setup();
  await s.recorder.toggle();
  await s.pass(4, 0);
  await s.recorder.toggle();
  assert.equal(s.sent.length, 0);
  const state = s.recorder.state();
  assert.ok(state.phase === 'idle' && /did not hear/.test(state.notice?.text ?? ''));
});

test('at the longest recording it stops, keeps the words and says so', async () => {
  const s = setup();
  await s.recorder.toggle();
  for (let i = 0; i < 10; i++) { await s.pass(29.9, TALK); await s.pass(0.2, HUSH); }
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(s.inserted, ['hello there']);
  assert.ok(s.sent[0].seconds <= 300);
  const state = s.recorder.state();
  assert.ok(state.phase === 'idle' && /up to 5 minutes/.test(state.notice?.text ?? ''), JSON.stringify(state));
});

test('a microphone unplugged while talking keeps what was said', async () => {
  const s = setup();
  await s.recorder.toggle();
  await s.pass(3, TALK);
  s.mics[0].onLost();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(s.inserted, ['hello there']);
  const state = s.recorder.state();
  assert.ok(state.phase === 'idle' && /disconnected/.test(state.notice?.text ?? ''));
});

for (const [what, change, expected] of [
  ['a page that is not secure', { unsupported: () => 'Voice needs https' }, /Voice needs https/],
  ['permission refused', { openMic: () => Promise.reject(named('NotAllowedError')) }, /blocked/],
  ['no microphone', { openMic: () => Promise.reject(named('NotFoundError')) }, /No microphone/],
  ['a microphone in use elsewhere', { openMic: () => Promise.reject(named('NotReadableError')) }, /another app/],
  ['acp not reachable', { status: () => Promise.reject(new Error('acp is not reachable')) }, /not reachable/],
] as Array<[string, Partial<RecorderDeps>, RegExp]>) {
  test(`says what is wrong: ${what}`, async () => {
    const s = setup(change);
    await s.recorder.toggle();
    const state = s.recorder.state();
    assert.ok(state.phase === 'idle' && expected.test(state.notice?.text ?? ''), JSON.stringify(state));
  });
}

for (const [state, expected] of [['no-engine', /speech program/], ['no-model', /speech model/]] as const) {
  test(`shows the setup steps before asking for the microphone: ${state}`, async () => {
    const steps = [{ text: 'Do this', command: 'this' }];
    const s = setup({ status: async () => ({ ...READY, state, model: null, setup: steps }) });
    await s.recorder.toggle();
    const now = s.recorder.state();
    assert.ok(now.phase === 'idle' && now.notice);
    assert.match(now.notice.text, expected);
    assert.deepEqual(now.notice.setup, steps);
    assert.equal(s.mics.length, 0);
  });
}

test('a failed recording can be tried again without saying it all again', async () => {
  let tries = 0;
  const s = setup({ transcribe: async () => { if (++tries === 1) throw new Error('The speech program stopped with an error.'); return 'second time'; } });
  await s.recorder.toggle();
  await s.pass(3, TALK);
  await s.recorder.toggle();
  const failed = s.recorder.state();
  assert.ok(failed.phase === 'idle' && failed.notice?.retry && /stopped with an error/.test(failed.notice.text));
  await s.recorder.retry();
  assert.deepEqual(s.inserted, ['second time']);
  // Used once, then forgotten.
  await s.recorder.retry();
  assert.equal(tries, 2);
});

test('cancel tells an opening microphone to let go at once', async () => {
  let given!: AbortSignal;
  const s = setup({ openMic: (_onLost, signal) => { given = signal; return new Promise(() => {}); } });
  void s.recorder.toggle();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(given.aborted, false);
  s.recorder.cancel();
  assert.equal(given.aborted, true);
});

test('a microphone is released on cancel while the browser still holds the sound back', async t => {
  const track = { onended: null, stopped: false, stop() { this.stopped = true; } };
  let closed = false;
  const before = { navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'), AudioContext: Object.getOwnPropertyDescriptor(globalThis, 'AudioContext') };
  t.after(() => { for (const [name, was] of Object.entries(before)) { if (was) Object.defineProperty(globalThis, name, was); else Reflect.deleteProperty(globalThis, name); } });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track] }) } } });
  Object.defineProperty(globalThis, 'AudioContext', { configurable: true, value: class { state = 'suspended'; resume() { return new Promise(() => {}); } close() { closed = true; return Promise.resolve(); } } });
  const cancel = new AbortController();
  const opening = openMic(() => {}, cancel.signal);
  opening.catch(() => {});
  await new Promise(resolve => setImmediate(resolve));
  cancel.abort();
  assert.equal(track.stopped, true);
  assert.equal(closed, true);
  await assert.rejects(opening);
});

/** Two parts with the question between them; the part numbered `bad` cannot be read. */
async function twoParts(bad: number, change: Partial<RecorderDeps> = {}) {
  const s = setup(change);
  const spoil = (n: number) => { if (n === bad) s.mics[n].finish = async () => { throw new Error('decode'); }; };
  await s.recorder.toggle();
  spoil(0);
  await s.pass(5, TALK);
  await s.pass(71, HUSH);
  const asking = s.recorder.state();
  await s.recorder.resume();
  spoil(1);
  await s.pass(3, TALK);
  await s.recorder.toggle();
  return { ...s, asking };
}

for (const bad of [0, 1]) {
  test(`a part that cannot be read is said, and the other part is still used: part ${bad + 1}`, async () => {
    const s = await twoParts(bad);
    assert.deepEqual(s.inserted, ['hello there']);
    const state = s.recorder.state();
    assert.ok(state.phase === 'idle' && /could not read part/.test(state.notice?.text ?? ''), JSON.stringify(state));
    if (bad === 0) assert.ok(s.asking.phase === 'asking' && /could not read part/.test(s.asking.problem ?? ''), JSON.stringify(s.asking));
  });
}

test('the warning about a lost part survives a failed first try', async () => {
  let tries = 0;
  const s = await twoParts(0, { transcribe: async () => { if (++tries === 1) throw new Error('busy'); return 'ok'; } });
  await s.recorder.retry();
  const state = s.recorder.state();
  assert.ok(state.phase === 'idle' && /could not read part/.test(state.notice?.text ?? ''), JSON.stringify(state));
});

test('a message is not sent while a recording could still add to it', () => {
  assert.equal(isBusy({ phase: 'idle', notice: null }), false);
  assert.equal(isBusy({ phase: 'idle', notice: { tone: 'bad', text: 'x', retry: true } }), false);
  for (const state of [{ phase: 'starting' }, { phase: 'listening', seconds: 0, level: 0 }, { phase: 'asking', heard: true }, { phase: 'writing' }] as const) assert.equal(isBusy(state), true);
});

test('when loud speech gives no words, acp says so and keeps the recording', async () => {
  const sent: number[] = [];
  const s = setup({ transcribe: async wav => { sent.push(wav.length); return sent.length === 1 ? '' : 'Hello.'; } });
  await s.recorder.toggle();
  await s.pass(3, TALK);
  await s.recorder.toggle();
  assert.deepEqual(s.inserted, []);
  const state = s.recorder.state();
  assert.ok(state.phase === 'idle' && /no words/.test(state.notice?.text ?? '') && state.notice?.retry, JSON.stringify(state));
  await s.recorder.retry();
  assert.deepEqual(s.inserted, ['Hello.']);
  assert.equal(sent[1], sent[0], 'the same recording is used');
});

// ---- Audio and text helpers ----

test('samples become a WAV the server takes, with loud peaks held at the limit', () => {
  const wav = Buffer.from(toWav(new Float32Array([0, 0.5, 1.5, -1.5])));
  assert.equal(wavSeconds(wav), 4 / RATE);
  assert.deepEqual([0, 1, 2, 3].map(i => wav.readInt16LE(44 + i * 2)), [0, 16384, 32767, -32768]);
});

test('loudness is the average strength of the sound', () => {
  assert.equal(loudness(new Float32Array(8)), 0);
  assert.ok(Math.abs(loudness(new Float32Array([0.5, -0.5, 0.5, -0.5])) - 0.5) < 1e-6);
});

test('spoken text goes in at the cursor and keeps what was typed', () => {
  assert.deepEqual(insertAt('', 0, 'Fix it.'), { text: 'Fix it.', cursor: 7 });
  assert.deepEqual(insertAt('Please', 6, 'fix it'), { text: 'Please fix it', cursor: 13 });
  assert.deepEqual(insertAt('one two', 3, 'and'), { text: 'one and two', cursor: 7 });
  assert.deepEqual(insertAt('one\n', 4, 'two'), { text: 'one\ntwo', cursor: 7 });
  assert.deepEqual(insertAt('fix, then', 3, 'it'), { text: 'fix it, then', cursor: 6 });
  assert.deepEqual(insertAt('short', 99, 'x'), { text: 'short x', cursor: 7 });
});

test('a message can be sent only when nothing can still change it', () => {
  const ready = { text: 'Hello', sending: false, uploading: 0, blocked: null, recording: false };
  assert.equal(canSend(ready), true);
  assert.equal(canSend({ ...ready, recording: true }), false);
  assert.equal(canSend({ ...ready, sending: true }), false);
  assert.equal(canSend({ ...ready, uploading: 1 }), false);
  assert.equal(canSend({ ...ready, blocked: 'No agent is ready.' }), false);
  assert.equal(canSend({ ...ready, text: '  ' }), false);
});
