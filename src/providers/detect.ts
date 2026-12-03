// Finds which agents are on this computer and whether each is signed in.

import { spawn, type ChildProcess } from 'node:child_process';
import { launchFor } from '../core/launch.js';
import { AGENTS, type AgentId } from './registry.js';

export interface CommandResult {
  /** The exit code, or null if the program never started or was stopped. */
  code: number | null;
  stdout: string;
  stderr: string;
  /** True when the program is not installed (not found on PATH). */
  missing: boolean;
  /** True when ACP stopped the program because it ran past its time limit. */
  timedOut?: boolean;
}

/**
 * Starts a program and waits for it. Passed in wherever a tool is run, so
 * tests can stand in for the real tools without an account or a network.
 */
export type CommandRunner = (
  binary: string,
  args: string[],
  options?: {
    cwd?: string;
    stream?: boolean;
    timeoutMs?: number;
    input?: string;
    /** Called with each piece of standard output as it arrives, for callers that show progress somewhere other than this terminal. */
    onStdout?: (chunk: string) => void;
  },
) => Promise<CommandResult>;

export interface AgentStatus {
  id: AgentId;
  name: string;
  installed: boolean;
  version?: string;
  signedIn: boolean;
  detail: string;
  /** What the user should do next, when something is missing. */
  next?: string;
}

/**
 * Stops a program and everything it started. On Windows, killing cmd.exe
 * leaves the agent it started running and using the plan, so the whole
 * process tree is ended instead.
 */
function stopTree(child: ChildProcess): void {
  if (process.platform === 'win32' && child.pid !== undefined) {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' }).on('error', () => child.kill());
  } else {
    child.kill();
  }
}

/** The real runner. */
export const runCommand: CommandRunner = (binary, args, options = {}) =>
  new Promise(resolve => {
    // No shell: the arguments go to the program exactly as given. A request
    // such as `fix it; rm -rf ~` is therefore just text, never a command.
    // Standard input is opened only when there is something to send. A tool
    // left with an open, empty input can wait on it forever.
    // On Windows an npm-installed tool is a .cmd file, started through cmd.exe.
    const launch = launchFor(binary, args);
    const child = spawn(launch.file, launch.args, { cwd: options.cwd, windowsVerbatimArguments: launch.windowsVerbatimArguments, stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (result: CommandResult) => { if (!settled) { settled = true; clearTimeout(timer); resolve({ timedOut: false, ...result }); } };

    // A tool waiting for input would otherwise hang ACP forever.
    const limit = options.timeoutMs ?? 30_000;
    const timer = setTimeout(() => { stopTree(child); finish({ code: null, stdout, stderr: `${stderr}\nStopped after ${limit} ms.`, missing: false, timedOut: true }); }, limit);

    if (child.stdin) {
      // A tool that exits before reading must not crash ACP with a broken pipe.
      child.stdin.on('error', () => {});
      child.stdin.end(options.input);
    }

    // Decoded as a stream, so a character split across two pieces arrives whole.
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', chunk => { stdout += chunk; if (options.stream) process.stdout.write(chunk); options.onStdout?.(String(chunk)); });
    child.stderr!.on('data', chunk => { stderr += chunk; if (options.stream) process.stderr.write(chunk); });
    child.on('error', error => finish({ code: null, stdout, stderr: String(error), missing: (error as NodeJS.ErrnoException).code === 'ENOENT' }));
    child.on('close', code => finish({ code, stdout, stderr, missing: false }));
  });

export async function listAgents(run: CommandRunner): Promise<AgentStatus[]> {
  // The tools are independent, so ask them all at once.
  return Promise.all(AGENTS.map(async agent => {
    const version = await run(agent.binary, ['--version']);
    if (version.missing) {
      return { id: agent.id, name: agent.name, installed: false, signedIn: false, detail: 'Not installed', next: agent.installHint };
    }

    const status = await run(agent.binary, agent.statusArgs);
    // Some tools print their status on the error stream, so read both.
    const signIn = agent.parseStatus(`${status.stdout}\n${status.stderr}`.trim());

    const result: AgentStatus = {
      id: agent.id,
      name: agent.name,
      installed: true,
      version: /\d+\.\d+\.\d+/.exec(version.stdout + version.stderr)?.[0],
      signedIn: signIn.signedIn,
      detail: signIn.detail,
    };
    // ACP shows the command instead of running it: signing in opens a browser
    // and belongs to the user, in the maker's own tool.
    if (!signIn.signedIn) result.next = `Run: ${agent.signInCommand}`;
    return result;
  }));
}
