// Finds which agents are on this computer and whether each is signed in.

import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { launchFor } from '../process/launch.js';
import { AGENTS, type AgentDefinition, type AgentId, type Model } from './registry.js';
import { API_PROVIDERS } from '../keys/providers.js';
import { copiedFromDotEnv } from '../process/dotenv.js';

export interface CommandResult {
  /** The exit code, or null if the program never started or was stopped. */
  code: number | null;
  stdout: string;
  stderr: string;
  /** True when the program is not installed (not found on PATH). */
  missing: boolean;
  /** True when ACP stopped the program because it ran past its time limit. */
  timedOut?: boolean;
  /** Why ACP refused to start the program, when it did (an unsafe Windows path). */
  refused?: string;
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
    /** The same for standard error. */
    onStderr?: (chunk: string) => void;
    /**
     * Variables added to the program's environment, for this program only.
     * How an API key reaches OpenCode: never as an argument, which the
     * process list shows, and never in a file.
     */
    env?: Record<string, string>;
    /** Called with the started program's process ID, so a caller can find what it leaves running. */
    onSpawn?: (pid: number) => void;
  },
) => Promise<CommandResult>;

export interface AgentStatus {
  id: AgentId;
  name: string;
  installed: boolean;
  version?: string;
  /** null when the tool has no command that reports its sign-in. */
  signedIn: boolean | null;
  /**
   * True when a run can be started: installed and signed in, or installed
   * with models it can use without a sign-in (OpenCode's free models), or
   * installed with a sign-in nobody can check (the run itself will say).
   */
  ready: boolean;
  detail: string;
  /** The models the tool can use now, when it can list them. */
  models?: Model[];
  /** What the user should do next, when something is missing. */
  next?: string;
  /** Why ACP will not start this tool. Set only when it is found but refused. */
  cannotStart?: string;
}

/**
 * Starts a program in the user's own terminal, so they can answer it: a
 * sign-in asks questions and opens a browser. Nothing it prints reaches ACP.
 */
export type InteractiveRunner = (binary: string, args: string[]) => Promise<{ code: number | null; missing: boolean; refused?: string }>;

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

/**
 * The real runner, with the way a start is planned passed in so tests can
 * plan one that fails. It never rejects: callers such as `listAgents` read
 * every outcome from the result.
 */
export const commandRunner = (plan: typeof launchFor = launchFor): CommandRunner => (binary, args, options = {}) =>
  new Promise(resolve => {
    // No shell: the arguments go to the program exactly as given. A request
    // such as `fix it; rm -rf ~` is therefore just text, never a command.
    // Standard input is opened only when there is something to send. A tool
    // left with an open, empty input can wait on it forever.
    // On Windows an npm-installed tool is a .cmd file, started through cmd.exe.
    let launch: ReturnType<typeof launchFor>;
    try {
      launch = plan(binary, args);
    } catch (error) {
      // A path or argument cmd.exe cannot carry safely: a failed start, with the reason.
      const reason = error instanceof Error ? error.message : String(error);
      resolve({ code: null, stdout: '', stderr: reason, missing: false, timedOut: false, refused: reason });
      return;
    }
    const child = spawn(launch.file, launch.args, { cwd: options.cwd, env: { ...agentEnv(), ...workingFolder(options.cwd), ...options.env }, windowsVerbatimArguments: launch.windowsVerbatimArguments, stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    if (child.pid !== undefined) options.onSpawn?.(child.pid);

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
    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', chunk => { stderr += chunk; if (options.stream) process.stderr.write(chunk); options.onStderr?.(String(chunk)); });
    child.on('error', error => finish({ code: null, stdout, stderr: String(error), missing: (error as NodeJS.ErrnoException).code === 'ENOENT' }));
    child.on('close', code => finish({ code, stdout, stderr, missing: false }));
  });

export const runCommand: CommandRunner = commandRunner();

/**
 * A shell sets PWD when it changes folder; `spawn` does not, and would pass on
 * the folder ACP was started from. OpenCode works in the folder PWD names, so
 * it edited the project itself instead of its worktree.
 */
const workingFolder = (cwd: string | undefined): { PWD?: string } => (cwd === undefined ? {} : { PWD: path.resolve(cwd) });

/** The real interactive runner: the tool shares ACP's terminal until it exits. Never rejects. */
export const interactiveRunner = (plan: typeof launchFor = launchFor): InteractiveRunner => (binary, args) =>
  new Promise(resolve => {
    let launch: ReturnType<typeof launchFor>;
    try {
      launch = plan(binary, args);
    } catch (error) {
      // The caller says why; printing here as well would say it twice.
      resolve({ code: null, missing: false, refused: error instanceof Error ? error.message : String(error) });
      return;
    }
    const child = spawn(launch.file, launch.args, { stdio: 'inherit', env: agentEnv(), windowsVerbatimArguments: launch.windowsVerbatimArguments });

    child.on('error', error => resolve({ code: null, missing: (error as NodeJS.ErrnoException).code === 'ENOENT' }));
    child.on('close', code => resolve({ code, missing: false }));
  });

export const runInteractive: InteractiveRunner = interactiveRunner();

/** What to type for the agent's own sign-in, said the same way everywhere. */
export function connectHint(agent: AgentDefinition): string {
  return agent.signInArgs ? `run acp connect ${agent.id} (it opens ${[agent.binary, ...agent.signInArgs].join(' ')})` : `run acp connect ${agent.id} to see how ${agent.name} signs in`;
}

export async function agentStatus(agent: AgentDefinition, run: CommandRunner): Promise<AgentStatus> {
  const version = await run(agent.binary, agent.versionArgs);
  if (version.missing) {
    return { id: agent.id, name: agent.name, installed: false, signedIn: false, ready: false, detail: 'Not installed', next: `install it: ${agent.install}` };
  }
  // Found, but ACP will not start it: not ready, whatever the sign-in, and
  // the reason is the fix, so it is kept rather than read as "not checked".
  if (version.refused) {
    return { id: agent.id, name: agent.name, installed: true, signedIn: null, ready: false, detail: version.refused, cannotStart: version.refused };
  }
  const base = { id: agent.id, name: agent.name, installed: true, version: /\d+\.\d+\.\d+/.exec(version.stdout + version.stderr)?.[0] };

  // The sign-in and the model list are independent questions; ask both at once.
  const [status, listed] = await Promise.all([
    agent.statusArgs ? run(agent.binary, agent.statusArgs) : undefined,
    agent.modelsArgs ? run(agent.binary, agent.modelsArgs, { timeoutMs: 60_000 }) : undefined,
  ]);
  // Some tools print their status on the error stream, so read both.
  const signIn = status && agent.parseStatus ? agent.parseStatus(`${status.stdout}\n${status.stderr}`.trim()) : undefined;
  // A list that failed tells nothing, which is different from an empty list.
  const models = listed && listed.code === 0 && agent.parseModels ? agent.parseModels(listed.stdout) : undefined;

  if (!signIn) {
    return { ...base, signedIn: null, ready: true, detail: `not checked: ${agent.name} has no command that reports it` };
  }
  const ready = signIn.signedIn || (models?.length ?? 0) > 0;
  const result: AgentStatus = { ...base, signedIn: signIn.signedIn, ready, detail: signIn.detail, ...(models ? { models } : {}) };
  // ACP opens the maker's own sign-in only when asked (`acp connect`):
  // signing in opens a browser and belongs to the user.
  if (!ready) result.next = connectHint(agent);
  return result;
}

export async function listAgents(run: CommandRunner): Promise<AgentStatus[]> {
  // The tools are independent, so ask them all at once.
  return Promise.all(AGENTS.map(agent => agentStatus(agent, run)));
}

/**
 * The environment an agent is started with: ACP's own, without
 * ACP_API_TOKEN, which is for the person's tools and would let an agent
 * drive the sessions API.
 */
// The keys and settings acp manages. One copied into acp's environment from
// the project's .env (where acp may have saved it) goes only to a run that
// asked for that service, which passes it itself and filters the output; a
// value set in the shell is the person's own to pass on.
const MANAGED = new Set(API_PROVIDERS.flatMap(provider => [provider.keyEnv, ...(provider.extra ?? []).map(setting => setting.env)]).map(name => name.toUpperCase()));

export function agentEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  // Matched without case: Windows keeps the casing a variable was set with
  // but finds it under any casing.
  return Object.fromEntries(Object.entries(env).filter(([name]) => {
    const upper = name.toUpperCase();
    if (['ACP_API_TOKEN', 'ACP_DESKTOP_INSTANCE'].includes(upper)) return false;
    return !(MANAGED.has(upper) && copiedFromDotEnv.has(name));
  }));
}
