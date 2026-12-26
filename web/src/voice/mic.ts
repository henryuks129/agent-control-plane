// The browser's side of a recording: the microphone, its loudness, and the
// sound as 16 kHz samples. Only browser built-ins, and nothing is stored.
import { loudness, SAMPLE_RATE } from './audio.js';
import type { Mic } from './recorder.js';

/** Browsers offer the microphone only on https and on this computer's own address. */
export function recordingProblem(): string | null {
  if (!window.isSecureContext) {
    return `Voice needs a secure page. Open acp on the computer it runs on, at http://localhost${location.port ? `:${location.port}` : ''}, or through an https address.`;
  }
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') return 'This browser cannot record sound. Update it or use another one.';
  return null;
}

/** Aborting `signal` while it opens turns the microphone off at once. */
export async function openMic(onLost: () => void, signal: AbortSignal): Promise<Mic> {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  let context: AudioContext | undefined;
  const release = () => {
    for (const track of stream.getTracks()) { track.onended = null; track.stop(); }
    if (context && context.state !== 'closed') void context.close();
  };
  const cancelled = new Promise<never>((_resolve, reject) => {
    const cancel = () => { release(); reject(new DOMException('Cancelled', 'AbortError')); };
    if (signal.aborted) cancel(); else signal.addEventListener('abort', cancel, { once: true });
  });
  // Only listened to while waiting below; a cancel after that has nothing left to stop here.
  cancelled.catch(() => {});
  // From here the microphone is on, so any failure has to turn it off again.
  try {
    if (signal.aborted) await cancelled;
    context = new AudioContext();
    // Browsers start it paused when the click was a while ago, and may never
    // answer, so a cancel has to get through while this waits.
    if (context.state === 'suspended') await Promise.race([context.resume(), cancelled]);
    const meter = context.createAnalyser();
    meter.fftSize = 2048;
    context.createMediaStreamSource(stream).connect(meter);
    const window = new Float32Array(meter.fftSize);

    const recorder = new MediaRecorder(stream);
    const chunks: Blob[] = [];
    recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
    const ended = new Promise<void>(resolve => { recorder.onstop = () => resolve(); });
    recorder.start();
    for (const track of stream.getTracks()) track.onended = onLost;

    return {
      loudness: () => { meter.getFloatTimeDomainData(window); return loudness(window); },
      release,
      async finish() {
        // Unplugging the microphone has already stopped the recorder.
        if (recorder.state !== 'inactive') recorder.stop();
        release();
        await ended;
        const recorded = await new Blob(chunks).arrayBuffer();
        // Decoding inside a 16 kHz context also converts to that rate.
        const sound = await new OfflineAudioContext(1, 1, SAMPLE_RATE).decodeAudioData(recorded);
        return sound.getChannelData(0);
      },
    };
  } catch (error) {
    release();
    throw error;
  }
}
