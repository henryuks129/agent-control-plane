// Starting acp's own server for the window: where it runs, with what
// environment, on which port, and knowing when it is ready.

import net from 'node:net';
import path from 'node:path';

type Env = Record<string, string | undefined>;

/** acp's CLI inside the app (`acpRoot` holds dist/, web/dist and package.json), run as `acp ui` in the project. */
export function serverLaunch({ acpRoot, project }: { acpRoot: string; project: string }) {
  return { entry: path.join(acpRoot, 'dist', 'src', 'cli', 'main.js'), args: ['ui'], cwd: project };
}

/**
 * The server's environment. Loopback only, whatever a `.env` or the shell
 * says: the app's server has no sign-in. The login shell's PATH, when it was
 * read, replaces the short one a program started from the Dock gets.
 */
export function serverEnvironment({ base, port, shellPath }: { base: Env; port: number; shellPath?: string }): Env {
  const env: Env = { ...base, ACP_UI_HOST: '127.0.0.1', ACP_UI_PORT: String(port), ACP_DESKTOP_DISCOVERY: '1' };
  delete env.ELECTRON_RUN_AS_NODE;
  if (shellPath) env.PATH = shellPath;
  return env;
}

/** A port nothing listens on, on 127.0.0.1. Never 4317, which a terminal `acp ui` uses. */
export async function freePort(): Promise<number> {
  for (;;) {
    const port = await new Promise<number>((resolve, reject) => {
      const server = net.createServer();
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const { port } = server.address() as net.AddressInfo;
        server.close(() => resolve(port));
      });
    });
    if (port !== 4317) return port;
  }
}

/**
 * Waits until `${origin}/healthz` answers 200. Stops early when `exited`
 * says the server has gone, so a crash is reported at once, not after the
 * time limit.
 */
export async function waitForHealth(origin: string, { timeoutMs = 20_000, intervalMs = 150, exited, instance }: { timeoutMs?: number; intervalMs?: number; exited?: () => string | undefined; instance?: string } = {}): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const gone = exited?.();
    if (gone) throw new Error(`acp's server ${gone}`);
    try {
      const response = await fetch(`${origin}/healthz`, { signal: AbortSignal.timeout(Math.max(100, Math.min(2000, deadline - Date.now()))) });
      if (response.ok && (!instance || response.headers.get('x-acp-instance') === instance)) return;
    } catch { /* not listening yet */ }
    if (Date.now() >= deadline) throw new Error(`acp's server did not start within ${Math.round(timeoutMs / 1000)} seconds`);
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
}

/**
 * The end of what a server wrote to stderr. A server that stops before it is
 * ready has said why there (a folder it could not protect, say); the person
 * should read that, not only an exit code.
 */
export function errorTail(limit = 2000) {
  let text = '';
  return {
    add(chunk: Buffer | string) { text = (text + chunk.toString()).slice(-limit); },
    exitMessage(code: number | null) {
      const said = text.trim();
      return said ? `exited with code ${code}:\n${said}` : `exited with code ${code}`;
    },
  };
}

/** Electron's utility environment drops empty values; restore their names before loading ACP. */
export function serverBootstrap(entry: string, args: string[], env: Env) {
 return {entry,args,emptyEnvironment:Object.keys(env).filter(name=>env[name]==='')};
}

/**
 * Closes a server's log once the server has exited and everything it wrote
 * has arrived. Each open starts a server with a log of its own; left open,
 * each would hold a file until the app quits.
 */
export async function closeLogWhenDone(log: NodeJS.WritableStream, outputs: Array<NodeJS.ReadableStream | null | undefined>, exited: Promise<string>): Promise<void> {
  const { finished } = await import('node:stream/promises');
  const why = await exited;
  // An output that errors has still stopped writing.
  await Promise.all(outputs.filter(output => output).map(output => finished(output!).catch(() => undefined)));
  log.end(`--- acp ${why}\n`);
}

/**
 * Everything a server start waits for before it forks the server. A start
 * whose time ran out (replaceServer gave up on it) is checked once more
 * after the last wait, right before the fork: the person's login shell can
 * take seconds, and a fork after that would put a server nobody wants
 * over the one a Try Again is already starting.
 */
export async function beforeFork(wanted: () => boolean, steps: { clearCache(): Promise<void>; port(): Promise<number>; shellPath(): Promise<string | undefined> }): Promise<{ port: number; shellPath: string | undefined }> {
  const givenUp = () => new Error('This start was given up on');
  await steps.clearCache();
  if (!wanted()) throw givenUp();
  const port = await steps.port();
  const shellPath = await steps.shellPath();
  if (!wanted()) throw givenUp();
  return { port, shellPath };
}
