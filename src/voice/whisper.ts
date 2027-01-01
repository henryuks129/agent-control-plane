// The first speech engine: a whisper.cpp program the person installed.
//
// The recording goes in on standard input and is never written to disk, so
// there is no temporary audio to delete, not even after a crash. The options,
// which hold words from project memory, go in a file only this person can
// read: every program on the computer can see a command line. acp never
// installs the program or downloads a model; it says how to.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { VoiceError, type EngineStatus, type SpeechEngine, type TranscribeOptions } from './engine.js';
import { wavSeconds } from './recording.js';

export interface WhisperOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  /** Where package managers put programs, looked in after PATH. */
  systemFolders?: string[];
  /** How long a recording of so many seconds may take. */
  timeoutMs?: (seconds: number) => number;
  /** Where the options file goes while the program runs. */
  temp?: string;
}

// Current builds, then the name older packages used.
const PROGRAMS = ['whisper-cli', 'whisper-cpp'];
// Homebrew's two homes; the first also holds most programs a person installs by hand.
const SYSTEM_FOLDERS = ['/usr/local/bin', '/opt/homebrew/bin'];
const GUIDE = 'docs/guides/voice.md';
const MAX_OUTPUT_BYTES = 1024 * 1024;
// Loading a model takes a while on a cold disk, and a slow computer can need
// longer than the recording itself.
const defaultTimeout = (seconds: number) => 60_000 + seconds * 3000;
// All the program needs. acp's own environment can hold API keys and its access token.
const PASSED_ON = ['PATH', 'HOME', 'USERPROFILE', 'SYSTEMROOT', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL'];

const isFile = (file: string) => { try { return fs.statSync(file).isFile(); } catch { return false; } };
const isProgram = (file: string) => { try { fs.accessSync(file, fs.constants.X_OK); return isFile(file); } catch { return false; } };

/** What the program prints, without its marks for noise and silence. */
export function cleanTranscript(output: string): string {
  return output
    .split('\n')
    .map(line => line.replace(/\[[^\]]*\]/g, ' ').trim())
    // A whole line in round brackets describes a sound: (door closes).
    .filter(line => line && !/^\([^)]*\)$/.test(line))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function whisperEngine({ env = process.env, home = os.homedir(), platform = process.platform, arch = process.arch, systemFolders = SYSTEM_FOLDERS, timeoutMs = defaultTimeout, temp = os.tmpdir() }: WhisperOptions = {}): SpeechEngine {
  const modelsDir = path.join(home, '.acp', 'models');
  // The program uses every core it is given and gigabytes of memory with a large model.
  let busy = false;

  // A path the person set is used or reported missing, never quietly replaced.
  function findProgram(): string | null {
    if (env.ACP_WHISPER_BIN) return isProgram(env.ACP_WHISPER_BIN) ? env.ACP_WHISPER_BIN : null;
    const folders = (env.PATH ?? env.Path ?? '').split(path.delimiter).filter(folder => path.isAbsolute(folder));
    // An app opened from the Dock can have a PATH without these, when the login
    // shell was too slow to say what it adds.
    if (platform !== 'win32') folders.push(path.join(home, '.local', 'bin'), ...systemFolders);
    const names = platform === 'win32' ? PROGRAMS.map(name => `${name}.exe`) : PROGRAMS;
    for (const name of names) for (const folder of folders) if (isProgram(path.join(folder, name))) return path.join(folder, name);
    return null;
  }

  function findModel(): string | null {
    if (env.ACP_WHISPER_MODEL) return isFile(env.ACP_WHISPER_MODEL) ? env.ACP_WHISPER_MODEL : null;
    let names: string[] = [];
    try { names = fs.readdirSync(modelsDir); } catch { /* none yet */ }
    // The one changed last, so a freshly downloaded model is used. One still
    // downloading has another ending (docs/guides/voice.md) and is passed over.
    return names.filter(name => /^ggml-.+\.bin$/.test(name)).map(name => path.join(modelsDir, name)).filter(isFile)
      .map(file => ({ file, added: fs.statSync(file).mtimeMs }))
      .sort((a, b) => b.added - a.added)[0]?.file ?? null;
  }

  const modelName = (file: string) => path.basename(file).replace(/^ggml-/, '').replace(/\.bin$/, '');

  function status(): EngineStatus {
    const program = findProgram();
    const model = findModel();
    if (program && model) return { state: 'ready', model: modelName(model), setup: [] };
    const setup: EngineStatus['setup'] = [];
    if (!program) {
      setup.push(env.ACP_WHISPER_BIN ? { text: `ACP_WHISPER_BIN is set, but there is no program at ${env.ACP_WHISPER_BIN}. Correct it, then restart acp.` }
        // On an Intel Mac Homebrew has to compile it and much else first.
        : platform === 'darwin' && arch === 'arm64' ? { text: 'Install the speech program:', command: 'brew install whisper.cpp' }
        : { text: `Install whisper.cpp so that whisper-cli is on your PATH, then restart acp. See ${GUIDE}.` });
    }
    if (!model) {
      setup.push(env.ACP_WHISPER_MODEL ? { text: `ACP_WHISPER_MODEL is set, but there is no file at ${env.ACP_WHISPER_MODEL}. Correct it, then restart acp.` }
        : { text: `Download a speech model into ${platform === 'win32' ? modelsDir : '~/.acp/models'}. ${GUIDE} helps you choose one.` });
    }
    return { state: program ? 'no-model' : 'no-engine', model: model && modelName(model), setup };
  }

  function run(program: string, args: string[], wav: Buffer, limit: number, signal?: AbortSignal): Promise<string> {
    return new Promise((resolve, reject) => {
      const given: NodeJS.ProcessEnv = {};
      for (const [key, value] of Object.entries(env)) if (PASSED_ON.includes(key.toUpperCase())) given[key] = value;
      const child = spawn(program, args, { env: given, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
      const chunks: Buffer[] = [];
      let size = 0;
      let stopped: VoiceError | undefined;
      // The answer waits for the program to end, so the next recording never runs beside it.
      const stop = (why: VoiceError) => { stopped ??= why; child.kill('SIGKILL'); };
      const cancel = () => stop(new VoiceError(499, 'Cancelled'));
      const timer = setTimeout(() => stop(new VoiceError(500, 'Turning speech into text took too long. Try a shorter recording or a smaller model.')), limit);
      const settle = () => { clearTimeout(timer); signal?.removeEventListener('abort', cancel); };
      signal?.addEventListener('abort', cancel, { once: true });
      if (signal?.aborted) cancel();
      child.stdout.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_OUTPUT_BYTES) stop(new VoiceError(500, 'The speech program returned too much text.'));
        else chunks.push(chunk);
      });
      child.on('error', () => { settle(); reject(stopped ?? new VoiceError(500, 'The speech program could not be started.')); });
      child.on('close', code => {
        settle();
        if (stopped) return reject(stopped);
        // Its own output is left out: it can hold what was said.
        if (code === 3) return reject(new VoiceError(500, 'The speech program could not open the model. Download it again.'));
        if (code !== 0) return reject(new VoiceError(500, 'The speech program stopped with an error. It has to be version 1.6 or newer. Run it by hand to see why.'));
        resolve(cleanTranscript(Buffer.concat(chunks).toString('utf8')));
      });
      // A program that ends before reading everything closes the pipe; its exit code says why.
      child.stdin.on('error', () => {});
      child.stdin.end(wav);
    });
  }

  async function transcribe(wav: Buffer, { hints, signal }: TranscribeOptions): Promise<string> {
    const seconds = wavSeconds(wav);
    const program = findProgram();
    const model = findModel();
    if (!program) throw new VoiceError(409, 'No speech program is installed.');
    if (!model) throw new VoiceError(409, 'There is no speech model yet.');
    if (busy) throw new VoiceError(429, 'acp is still working on another recording. Try again when it is done.');
    // Models named .en know only English; the others are asked to find the language.
    const args = ['-m', model, '-f', '-', '-l', /\.en\b/.test(path.basename(model)) ? 'en' : 'auto', '-nt', '-np'];
    // Since 1.8 the program names its output after its input. For "-" that means
    // it prints nothing, so it gets another name. No file is written: that takes
    // one of the options that choose a format.
    args.push('-of', 'text');
    if (hints.length) args.push('--prompt', `Words used here: ${hints.join(', ')}.`);
    busy = true;
    let folder: string | undefined;
    try {
      // The folder mkdtemp makes is closed to other accounts, and so is the file.
      folder = fs.mkdtempSync(path.join(temp, 'acp-voice-'));
      const options = path.join(folder, 'options');
      // The program reads one option per line, so a line break would start another.
      fs.writeFileSync(options, args.map(arg => arg.replace(/[\r\n]+/g, ' ')).join('\n'), { mode: 0o600 });
      return await run(program, [`@${options}`], wav, timeoutMs(seconds), signal);
    } finally {
      busy = false;
      if (folder) fs.rmSync(folder, { recursive: true, force: true });
    }
  }

  return { status, transcribe };
}
