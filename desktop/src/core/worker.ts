// The app's worker mode. acp's server starts each session's background
// worker by running the app's own binary (src/sessions/process.ts). The
// RunAsNode fuse is off, so that binary is not a general Node: it runs acp's
// `sessions:work` and nothing else, and the entry point is the app's own,
// never one named on the command line.

export const WORKER_FLAG = '--acp-session-worker';

export interface WorkerRequest { sessionId: string; turn?: number; launch?: string }

// The shape startSession gives ids (`s-` and lowercase base-36 and hex).
const SESSION_ID = /^s-[a-z0-9]{1,40}$/;
const TURN = /^[1-9][0-9]{0,8}$/;
// A turn's launch token, as the session store makes it (8 random bytes in hex).
const LAUNCH = /^[0-9a-f]{16}$/;

/** A worker request, `'invalid'` when the flag is there but its values are not acceptable, or undefined for a normal start. */
export function parseWorkerArgs(argv: readonly string[]): WorkerRequest | 'invalid' | undefined {
  const at = argv.indexOf(WORKER_FLAG);
  if (at < 0) return undefined;
  const [sessionId, turn, launch, ...extra] = argv.slice(at + 1);
  if (!sessionId || !SESSION_ID.test(sessionId) || extra.length) return 'invalid';
  if (turn === undefined) return { sessionId };
  if (!TURN.test(turn)) return 'invalid';
  if (launch === undefined) return { sessionId, turn: Number(turn) };
  return LAUNCH.test(launch) ? { sessionId, turn: Number(turn), launch } : 'invalid';
}

/** The argv acp's CLI reads when the app runs it as a worker. */
export function workerArgv(execPath: string, entry: string, request: WorkerRequest): string[] {
  return [execPath, entry, 'sessions:work', request.sessionId, ...(request.turn === undefined ? [] : [String(request.turn), ...(request.launch ? [request.launch] : [])])];
}

// The app's MCP mode: an agent acp started runs acp's MCP server through
// the app's own binary, as there is no `acp` command (src/mcp/attach.ts). It
// takes no file or folder, only whether the server is read-only.
export const MCP_FLAG = '--acp-mcp';

export function parseMcpArgs(argv: readonly string[]): { readOnly: boolean } | 'invalid' | undefined {
  const at = argv.indexOf(MCP_FLAG);
  if (at < 0) return undefined;
  const rest = argv.slice(at + 1);
  if (rest.length === 0) return { readOnly: false };
  return rest.length === 1 && rest[0] === '--read-only' ? { readOnly: true } : 'invalid';
}
