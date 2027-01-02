// The recording the app sends. One fixed format, so nothing here has to
// decode audio and nothing unexpected reaches the speech program.
import { VoiceError } from './engine.js';

export const MAX_RECORDING_SECONDS = 300;
export const TOO_LONG = 'Recordings can be up to 5 minutes. Record it in parts.';

const HEADER_BYTES = 44;
const BYTES_PER_SECOND = 16_000 * 2;

/** The one header a recording with this much sound can have. */
function headerFor(dataBytes: number): Buffer {
  const header = Buffer.alloc(HEADER_BYTES);
  header.write('RIFF', 0); header.writeUInt32LE(HEADER_BYTES - 8 + dataBytes, 4); header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16_000, 24); header.writeUInt32LE(BYTES_PER_SECOND, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
  header.write('data', 36); header.writeUInt32LE(dataBytes, 40);
  return header;
}

/** The length of a 16 kHz, 16-bit, mono WAV. Refuses anything else, and anything too long. */
export function wavSeconds(wav: Buffer): number {
  const dataBytes = wav.length - HEADER_BYTES;
  // Compared whole, so the speech program never reads a header acp has not checked.
  const known = dataBytes > 0 && dataBytes % 2 === 0 && wav.subarray(0, HEADER_BYTES).equals(headerFor(dataBytes));
  if (!known) throw new VoiceError(400, 'This is not a recording acp can read');
  const seconds = dataBytes / BYTES_PER_SECOND;
  // The browser stops at the limit, but its timer can run a moment late.
  if (seconds > MAX_RECORDING_SECONDS + 1) throw new VoiceError(413, TOO_LONG);
  return seconds;
}
