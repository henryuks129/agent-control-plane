// One voice recording, from the click on the microphone to text in the
// message box. Everything the browser or the server does comes in through
// `RecorderDeps`, so the rules here run in tests without either.
import type { VoiceStatus } from '../../../src/app/contracts.js';
import { SAMPLE_RATE, toWav } from './audio.js';

/** An open microphone that is recording. */
export interface Mic {
  /** How loud it is right now, 0 to 1. */
  loudness(): number;
  /** Turns the microphone off and gives what it recorded. */
  finish(): Promise<Float32Array>;
  /** Turns the microphone off and forgets what it recorded. */
  release(): void;
}

export interface RecorderDeps {
  /** Why this page cannot record at all, or null. */
  unsupported(): string | null;
  status(): Promise<VoiceStatus>;
  /** `onLost` is called if the microphone goes away, for example when unplugged. `signal` stops it while it opens. */
  openMic(onLost: () => void, signal: AbortSignal): Promise<Mic>;
  transcribe(wav: Uint8Array<ArrayBuffer>, signal: AbortSignal): Promise<string>;
  insert(text: string): void;
  silenceSeconds(): number;
  now(): number;
}

export interface Notice {
  tone: 'warn' | 'bad';
  text: string;
  setup?: VoiceStatus['setup'];
  /** The recording is still held and can be sent again. */
  retry?: boolean;
}

export type RecorderState =
  | { phase: 'idle'; notice: Notice | null }
  | { phase: 'starting' }
  | { phase: 'listening'; seconds: number; level: number }
  | { phase: 'asking'; heard: boolean; problem?: string }
  | { phase: 'writing' };

/** Sound this quiet is never a voice, however quiet the room. */
const QUIET = 0.008;
/** How far above the room's own noise a voice has to be. */
const ABOVE_NOISE = 3;
/** The end of a word can be quiet, so this much is kept after the last loud moment. */
const KEEP_AFTER_SPEECH_MS = 2000;

const LOST_PART = 'acp could not read part of the recording, so some words may be missing.';

/** While this is true a recording can still add text, so the message is not finished. */
export const isBusy = (state: RecorderState) => state.phase !== 'idle';

const words = (error: unknown) => (error instanceof Error ? error.message : String(error));

function micProblem(error: unknown): string {
  switch ((error as { name?: string } | null)?.name) {
    case 'NotAllowedError': case 'SecurityError': return 'The microphone is blocked. Allow it for this page in your browser and system settings, then try again.';
    case 'NotFoundError': case 'OverconstrainedError': return 'No microphone was found. Connect one, then try again.';
    case 'NotReadableError': return 'The microphone could not be opened. Close another app that may be using it, then try again.';
    default: return `The microphone could not be opened: ${words(error)}`;
  }
}

export function createRecorder(deps: RecorderDeps) {
  let state: RecorderState = { phase: 'idle', notice: null };
  const listeners = new Set<() => void>();
  // Every start or cancel begins a new run; an answer that arrives for an older run is dropped.
  let run = 0;
  let mic: Mic | null = null;
  let maxSeconds = 0;
  let parts: Float32Array[] = [];
  let finishing: Promise<void> = Promise.resolve();
  let request: AbortController | null = null;
  let unsent: { wav: Uint8Array<ArrayBuffer>; after: Notice | null } | null = null;
  let opening = new AbortController();
  // A part of this recording that the browser could not read back.
  let lostPart = false;
  // The part being recorded now: when it began, when a voice was last heard, and the room's own noise.
  let began = 0;
  let spokeAt: number | null = null;
  let noise = 0;

  const set = (next: RecorderState) => { state = next; for (const listener of listeners) listener(); };
  const idle = (notice: Notice | null = null) => set({ phase: 'idle', notice });
  const kept = () => parts.reduce((sum, part) => sum + part.length, 0) / SAMPLE_RATE;

  function forget() {
    run++;
    opening.abort();
    opening = new AbortController();
    lostPart = false;
    mic?.release();
    mic = null;
    request?.abort();
    request = null;
    parts = [];
    // The next recording must not wait for this one to be read back.
    finishing = Promise.resolve();
    unsent = null;
  }

  function cancel() { forget(); idle(); }

  async function listen(current: number) {
    const opened = await deps.openMic(() => { if (current === run && mic === opened) void stop({ tone: 'warn', text: 'The microphone was disconnected, so acp stopped there.' }); }, opening.signal);
    if (current !== run) { opened.release(); return; }
    mic = opened;
    began = deps.now();
    spokeAt = null;
    noise = 0.01;
    set({ phase: 'listening', seconds: kept(), level: 0 });
  }

  async function start() {
    if (state.phase !== 'idle') return;
    forget();
    const current = run;
    const unsupported = deps.unsupported();
    if (unsupported) return idle({ tone: 'warn', text: unsupported });
    set({ phase: 'starting' });
    try {
      const status = await deps.status();
      if (current !== run) return;
      // Said before the microphone is asked for: there is no use for it yet.
      if (status.state !== 'ready') {
        return idle({ tone: 'warn', text: status.state === 'no-engine' ? 'Voice needs a speech program on the computer running acp.' : 'Voice needs a speech model on the computer running acp.', setup: status.setup });
      }
      maxSeconds = status.maxSeconds;
    } catch (error) {
      if (current === run) idle({ tone: 'bad', text: words(error) });
      return;
    }
    try { await listen(current); } catch (error) { if (current === run) idle({ tone: 'bad', text: micProblem(error) }); }
  }

  /** Turns the microphone off and keeps the part with a voice in it. */
  function closePart() {
    if (!mic) return;
    const open = mic;
    const current = run;
    const heardUntil = spokeAt === null ? 0 : (spokeAt - began + KEEP_AFTER_SPEECH_MS) / 1000;
    mic = null;
    if (!heardUntil) { open.release(); return; }
    finishing = open.finish().then(samples => {
      // Speech engines make up words for long silences, so the silence is cut off.
      // Copied, so the whole recording is not kept for the few seconds in it.
      if (current === run) parts.push(samples.slice(0, Math.ceil(heardUntil * SAMPLE_RATE)));
    }, () => {
      if (current !== run) return;
      lostPart = true;
      if (state.phase === 'asking') set({ ...state, problem: LOST_PART });
    });
  }

  function tick() {
    if (!mic || state.phase !== 'listening') return;
    const now = deps.now();
    const level = mic.loudness();
    // Follows the quietest moments at once and rises slowly, so a fan counts as
    // silence and a voice does not. It has a ceiling, so long talking cannot raise it far.
    const floor = Math.min(noise, 0.02);
    noise = level < floor ? level : floor + (level - floor) * 0.002;
    if (level > Math.max(QUIET, noise * ABOVE_NOISE)) spokeAt = now;
    const seconds = kept() + (now - began) / 1000;
    if (seconds >= maxSeconds) return void stop({ tone: 'warn', text: `Recordings can be up to ${Math.round(maxSeconds / 60)} minutes, so acp stopped there. Click the microphone to add more.` });
    if (now - (spokeAt ?? began) >= deps.silenceSeconds() * 1000) {
      const heard = spokeAt !== null || parts.length > 0;
      closePart();
      return set({ phase: 'asking', heard });
    }
    // The square root makes a quiet voice visible on the meter.
    set({ phase: 'listening', seconds, level: Math.min(1, Math.sqrt(level) * 2) });
  }

  async function write(wav: Uint8Array<ArrayBuffer>, after: Notice | null) {
    const current = run;
    request = new AbortController();
    unsent = { wav, after };
    set({ phase: 'writing' });
    try {
      const text = await deps.transcribe(wav, request.signal);
      if (current !== run) return;
      // Only a recording with a clear sound gets this far, so no words means
      // something went wrong, and what was said must not be lost.
      if (!text) return idle({ tone: 'warn', text: 'acp heard you, but got no words back from the speech program. The recording is kept.', retry: true });
      unsent = null;
      deps.insert(text);
      idle(after);
    } catch (error) {
      if (current === run) idle({ tone: 'bad', text: words(error), retry: true });
    }
  }

  /** Stops listening and turns what was said into text. */
  async function stop(after: Notice | null = null) {
    if (state.phase !== 'listening' && state.phase !== 'asking') return;
    const current = run;
    closePart();
    set({ phase: 'writing' });
    await finishing;
    if (current !== run) return;
    if (lostPart && !parts.length) return idle({ tone: 'bad', text: 'The browser could not read the recording. Try again.' });
    const all = new Float32Array(Math.min(parts.reduce((sum, part) => sum + part.length, 0), maxSeconds * SAMPLE_RATE));
    let at = 0;
    for (const part of parts) { all.set(part.subarray(0, all.length - at), at); at = Math.min(all.length, at + part.length); }
    parts = [];
    if (!all.length) return idle({ tone: 'warn', text: 'acp did not hear anything. Check that the right microphone is chosen and not muted.' });
    const missing: Notice | null = lostPart ? { tone: 'warn', text: after ? `${LOST_PART} ${after.text}` : LOST_PART } : after;
    await write(toWav(all), missing);
  }

  /** After the question: listens again and adds to what was said. */
  async function resume() {
    if (state.phase !== 'asking') return;
    const current = run;
    const { heard } = state;
    set({ phase: 'starting' });
    await finishing;
    if (current !== run) return;
    try { await listen(current); } catch (error) { if (current === run) set({ phase: 'asking', heard, problem: micProblem(error) }); }
  }

  async function retry() {
    if (state.phase === 'idle' && unsent) await write(unsent.wav, unsent.after);
  }

  return {
    state: () => state,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    start, stop: () => stop(), resume, cancel, retry, tick,
    toggle: () => (state.phase === 'listening' ? stop() : start()),
  };
}

export type Recorder = ReturnType<typeof createRecorder>;
