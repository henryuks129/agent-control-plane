// The recording the app sends. One fixed format, so nothing here has to
// decode audio and nothing unexpected reaches the speech program.
import { VoiceError } from './engine.js';

export const MAX_RECORDING_SECONDS = 300;
export const TOO_LONG = 'Recordings can be up to 5 minutes. Record it in parts.';

const HEADER_BYTES = 44;
const BYTES_PER_SECOND = 16_000 * 2;

/** The length of a 16 kHz, 16-bit, mono WAV. Refuses anything else, and anything too long. */
export function wavSeconds(wav: Buffer): number {
  const known = wav.length > HEADER_BYTES
    && wav.toString('latin1', 0, 4) === 'RIFF' && wav.toString('latin1', 8, 16) === 'WAVEfmt '
    && wav.readUInt16LE(20) === 1 && wav.readUInt16LE(22) === 1
    && wav.readUInt32LE(24) === 16_000 && wav.readUInt16LE(34) === 16
    && wav.toString('latin1', 36, 40) === 'data' && wav.readUInt32LE(40) === wav.length - HEADER_BYTES;
  if (!known) throw new VoiceError(400, 'This is not a recording acp can read');
  const seconds = (wav.length - HEADER_BYTES) / BYTES_PER_SECOND;
  // The browser stops at the limit, but its timer can run a moment late.
  if (seconds > MAX_RECORDING_SECONDS + 1) throw new VoiceError(413, TOO_LONG);
  return seconds;
}
