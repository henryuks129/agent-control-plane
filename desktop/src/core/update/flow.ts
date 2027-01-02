// The wait before an update installs, apart from Electron so a test can run
// it against acp's real server: hold, look, ask, stop what the person
// confirmed, and install only while no agent works (ADR-0010, Updates).

import { busyWords, installGate, stopForUpdate, withWorkingThreads, type Gate, type Worker } from './agents.js';

export interface ServerRef { origin: string; token: string }
interface ThreadRow { id: string; name: string; status: string; turns: number }

/** acp's own server, called with the app's token; an answer that is not 2xx throws. */
export function serverClient(current: () => ServerRef | undefined) {
  async function call<T>(route: string, body?: unknown): Promise<T> {
    const server = current();
    if (!server) throw new Error('acp’s server is not running');
    const response = await fetch(`${server.origin}${route}`, { method: body === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${server.token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new Error(`acp’s server answered ${response.status}: ${(await response.text()).slice(0, 200)}`);
    return await response.json() as T;
  }
  return {
    call,
    /** With no server, no turn of the app's can start, so there is nothing to hold. */
    async hold(on: boolean) {
      if (!current()) return;
      const { held } = await call<{ held: boolean }>('/api/desktop/hold', { on });
      if (held !== on) throw new Error('acp’s server did not take the hold');
    },
    /** This project's threads; undefined with no server, null when they cannot be read. */
    async threads(): Promise<ThreadRow[] | null | undefined> {
      if (!current()) return undefined;
      return call<{ threads: ThreadRow[] }>('/api/app/threads').then(answer => answer.threads, () => null);
    },
    stopThread: async (id: string, turn: number) => { await call(`/api/app/threads/${encodeURIComponent(id)}/stop`, { turn }); },
  };
}

export type ServerClient = ReturnType<typeof serverClient>;

export interface FlowDeps {
  client: ServerClient;
  /** Every project's workers from the process list; null when it cannot be read. */
  listWorkers(): Promise<Worker[] | null>;
  /** Runs `task` alone, as the project-switch queue does, so the hold and the install see one server. */
  exclusive<T>(task: () => Promise<T>): Promise<T>;
  /** Tells the person the update waits; 'stop' only once they chose and confirmed stopping `words`. */
  /** `outside`: how many of them belong to other projects, which only their group's end can stop. */
  ask(gate: Gate, words: string, outside: number): Promise<'wait' | 'stop'>;
  /** The install, run while held; it lets go itself if it fails before the new version is in place. */
  install(): Promise<void>;
  /** The update is ready and waiting (the menu says so). */
  waiting(): void;
  /** True once the person asked to see the choice again. */
  reask(): boolean;
  /** The time between looks; may end early. */
  pause(): Promise<void>;
  stopGroup(pid: number): Promise<boolean>;
  groupAlive(pid: number): boolean;
  log(line: string): void;
  /** How long acp's own stop gets before a group is ended, in ms. */
  graceMs?: number;
}

/** Every project's workers, and this project's threads acp counts as working; null when either cannot be read. */
export async function listAgents(deps: Pick<FlowDeps, 'client' | 'listWorkers'>): Promise<Worker[] | null> {
  return withWorkingThreads(await deps.listWorkers(), await deps.client.threads());
}

/** Installs once no agent works, asking the person first and stopping only what they confirmed. */
export async function installWhenAgentsFinish(deps: FlowDeps): Promise<void> {
  const list = () => listAgents(deps);
  for (let asked = false; ;) {
    const gate = await deps.exclusive(async () => {
      const gate = await installGate({ hold: on => deps.client.hold(on), list });
      if (gate.state === 'go') await deps.install();
      return gate;
    });
    if (gate.state === 'go') return;
    deps.waiting();
    if (!asked || deps.reask()) {
      asked = true;
      const threads = await deps.client.threads().catch(() => null);
      const names = new Map((threads ?? []).map(thread => [thread.id, thread.name]));
      const words = gate.state === 'busy' ? busyWords(gate.workers, names) : '';
      const outside = gate.state === 'busy' ? gate.workers.filter(worker => !names.has(worker.sessionId)).length : 0;
      if (await deps.ask(gate, words, outside) === 'stop' && gate.state === 'busy') {
        const stopped = await stopForUpdate(gate.workers, new Set(names.keys()), { hold: on => deps.client.hold(on), list, stopThread: deps.client.stopThread, stopGroup: deps.stopGroup, groupAlive: deps.groupAlive, log: deps.log, graceMs: deps.graceMs });
        deps.log(`stopped ${stopped} of ${gate.workers.length} agent(s) to install the update`);
        continue;
      }
    }
    await deps.pause();
  }
}
