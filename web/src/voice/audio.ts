// Plain sums on sound and text, kept apart from the browser so they can be tested.

/** What the speech program reads: 16,000 samples a second, one channel. */
export const SAMPLE_RATE = 16_000;

/** Average strength of the sound (root mean square), 0 to 1. */
export function loudness(samples: Float32Array): number {
  let sum = 0;
  for (const sample of samples) sum += sample * sample;
  return samples.length ? Math.sqrt(sum / samples.length) : 0;
}

/** A 16-bit mono WAV of samples between -1 and 1. */
export function toWav(samples: Float32Array): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(44 + samples.length * 2);
  const view = new DataView(bytes.buffer);
  const word = (at: number, text: string) => { for (let i = 0; i < text.length; i++) bytes[at + i] = text.charCodeAt(i); };
  word(0, 'RIFF'); view.setUint32(4, 36 + samples.length * 2, true); word(8, 'WAVEfmt ');
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, SAMPLE_RATE, true); view.setUint32(28, SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  word(36, 'data'); view.setUint32(40, samples.length * 2, true);
  samples.forEach((sample, i) => view.setInt16(44 + i * 2, Math.max(-32768, Math.min(32767, Math.round(sample * 32768))), true));
  return bytes;
}

/** Puts spoken words into typed text at the cursor, with spaces where they are needed. */
export function insertAt(text: string, at: number, spoken: string): { text: string; cursor: number } {
  const before = text.slice(0, at);
  const after = text.slice(at);
  const start = before + (before && !/\s$/.test(before) ? ' ' : '') + spoken;
  return { text: start + (after && !/^[\s.,;:!?)]/.test(after) ? ' ' : '') + after, cursor: start.length };
}
