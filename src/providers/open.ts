// Starts a program and keeps talking to it, for agents that hold a
// conversation over standard input and output. `runCommand` in detect.ts is
// for programs that are given everything at once.

import { spawn } from 'node:child_process';
import { launchFor } from '../process/launch.js';
import { agentEnv, stopTree, workingFolder } from './detect.js';

export interface ProgramExit {
  code: number | null;
  /** True when the program is not installed (not found on PATH). */
  missing: boolean;
}

export interface OpenProgram {
  pid?: number;
  write(text: string): void;
  /** Ends the program's standard input, which asks it to finish. */
  closeInput(): void;
  /** Ends the program; `force` when asking did not work. */
  stop(force?: boolean): void;
  /** Settles once the program has exited and its output has been read. Never rejects. */
  exited: Promise<ProgramExit>;
}

export type ProgramOpener = (binary: string, args: string[], options: { cwd: string; onStdout(chunk: string): void }) => OpenProgram;

/** Throws when the program cannot be started safely (a Windows path cmd.exe cannot carry). */
export const openProgram: ProgramOpener = (binary, args, options) => {
  const launch = launchFor(binary, args);
  // What the program writes to its error stream is dropped: agents log there,
  // and a log can hold a token.
  const child = spawn(launch.file, launch.args, { cwd: options.cwd, env: { ...agentEnv(), ...workingFolder(options.cwd) }, windowsVerbatimArguments: launch.windowsVerbatimArguments, stdio: ['pipe', 'pipe', 'ignore'] });
  // A program that exits before reading must not crash acp with a broken pipe.
  child.stdin.on('error', () => {});
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => options.onStdout(String(chunk)));
  const exited = new Promise<ProgramExit>(resolve => {
    child.on('error', error => { if (child.pid === undefined) resolve({ code: null, missing: (error as NodeJS.ErrnoException).code === 'ENOENT' }); });
    child.on('close', code => resolve({ code, missing: false }));
  });
  return {
    pid: child.pid,
    write: text => { child.stdin.write(text); },
    closeInput: () => { child.stdin.end(); },
    stop: force => { if (force) child.kill('SIGKILL'); else stopTree(child); },
    exited,
  };
};
