// What acp needs from a speech engine, so another one can be added without
// touching the API or the app. An engine runs on the computer acp runs on.

export interface EngineStatus {
  state: 'ready' | 'no-engine' | 'no-model';
  /** The model in use, by the name people know it by, such as `small.en`. */
  model: string | null;
  /** What is left to do before voice works, in order. Empty when ready. */
  setup: Array<{ text: string; command?: string }>;
}

export interface TranscribeOptions {
  /** Names that help the engine spell them right. Never words from project memory: one could be a password. */
  hints: string[];
  signal?: AbortSignal;
}

export interface SpeechEngine {
  /** Only looks at files: it never starts the engine or loads a model. */
  status(): EngineStatus;
  /** Turns one recording (16 kHz, 16-bit, mono WAV) into text. Rejects with a VoiceError. */
  transcribe(wav: Buffer, options: TranscribeOptions): Promise<string>;
}

/** A refusal or failure whose message is safe to show: it never holds what was said. */
export class VoiceError extends Error {
  constructor(public status: number, message: string) { super(message); }
}
