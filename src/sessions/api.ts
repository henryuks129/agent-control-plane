// Sessions over HTTP, as JSON (ADR-0009 §8). Data only: what a page shows is
// not decided yet.
//
//   GET  /api/sessions[?all=1]                  sessions of this project (or every project)
//   GET  /api/sessions/:session                 one session with its turns and checkpoint
//   GET  /api/sessions/:session/output?from=N   output from byte N on, and the next N
//   POST /api/sessions                          start one: {agent, request, name?, mode?, model?, files?, timeoutMinutes?}
//   POST /api/sessions/:session/messages        a follow-up: {text}
//   POST /api/sessions/:session/stop            stop it
//
// `:session` is a session's id or its name.
//
// Every route, reading as well as writing, needs `Authorization: Bearer
// <token>`: sessions hold requests, agent output and worktree paths, and any
// program on the computer can reach a local port. The token is in
// `api-token` in ACP's data folder, or is set with ACP_API_TOKEN.

import { spawnSync } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import type http from 'node:http';
import os from 'node:os';
import path from 'node:path';
// Writes are checked by writeRefusal (src/cli/guard.ts): JSON only, never from another site.
import { writeRefusal } from '../cli/guard.js';
import { listSessions, readOutput, sendFollowUp, SERVER_BUSY_MS, showSession, startSession, stopSession, type SessionDeps, type Where } from './service.js';

function json(response: http.ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  response.end(JSON.stringify(body));
}

async function body(request: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) return {};
  const value = JSON.parse(text);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a JSON object');
  return value;
}

const optionalString = (value: unknown, field: string) => {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new Error(`${field} must be a string`);
  return value;
};

export function statusFor(message: string): number {
  if (/^No session called/.test(message)) return 404;
  if (/still working|already working|already exists|thread is closed|so nothing was stopped/.test(message)) return 409;
  return 400;
}

const MIN_TOKEN = 20;
// What holdsToken can read after "Bearer ": visible characters, no spaces.
const TOKEN_FORMAT = /^[\x21-\x7E]+$/;

function checkToken(token: string, where: string): string {
  if (token.length < MIN_TOKEN) throw new Error(`${where} must be at least ${MIN_TOKEN} characters.`);
  if (!TOKEN_FORMAT.test(token)) throw new Error(`${where} must be visible characters without spaces.`);
  return token;
}

/**
 * The token callers of the sessions API must send. ACP_API_TOKEN when set;
 * otherwise made once and kept in `api-token` in the data folder, readable
 * only by the person who owns it.
 */
/**
 * Runs `work` while holding a lock folder beside `file` (making a folder is
 * atomic everywhere). A slow publisher may still hold the lock, so timeout refuses rather than
 * stealing it and risking replacement of a published token.
 */
function withFileLock<T>(file: string, work: () => T): T {
  const lock = `${file}.lock`;
  try { fs.mkdirSync(lock); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('Another ACP holds the API token publication lock. Retry after it finishes; remove a stale lock only after all ACP servers have stopped.');
    throw error;
  }
  try {
    return work();
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
}

/**
 * On Windows a file's mode does not limit who can read it: it takes the
 * folder's inherited access list. This replaces that list with one entry for
 * the current account.
 */
function ownerOnlyOnWindows(file: string) {
  const result = spawnSync('icacls', [file, '/inheritance:r', '/grant:r', `${os.userInfo().username}:F`], { stdio: 'ignore', windowsHide: true });
  if (result.error || result.status !== 0) throw new Error(`icacls exited with ${result.error?.message ?? result.status}`);
}

/** `link`, `exists`, `platform` and `restrict` stand in for the system in tests. */
export function apiToken(dataDir: string, env: NodeJS.ProcessEnv = process.env, fsCalls: { link?: (from: string, to: string) => void; exists?: (file: string) => boolean; platform?: NodeJS.Platform; restrict?: (file: string) => void } = {}): string {
  const link = fsCalls.link ?? fs.linkSync;
  const exists = fsCalls.exists ?? fs.existsSync;
  const platform = fsCalls.platform ?? process.platform;
  const restrict = fsCalls.restrict ?? ownerOnlyOnWindows;
  const set = env.ACP_API_TOKEN?.trim();
  if (set) return checkToken(set, 'ACP_API_TOKEN');
  const file = path.join(dataDir, 'api-token');
  if (!exists(file)) {
    fs.mkdirSync(dataDir, { recursive: true });
    // Written whole to a file of its own, then linked into place: another
    // ACP never reads it half-written, and if two start at once the first
    // link wins and the other reads that token.
    const draft = `${file}.${process.pid}.${randomBytes(4).toString('hex')}`;
    try {
      fs.writeFileSync(draft, '', { flag: 'wx', mode: 0o600 });
      // Made private while still empty, so the token is never in a file
      // another account can read.
      if (platform === 'win32') {
        try {
          restrict(draft);
        } catch (error) {
          throw new Error(`ACP could not make ${file} private to your account (${error instanceof Error ? error.message : String(error)}), so it did not write a token there. Set ACP_API_TOKEN instead.`);
        }
      }
      fs.appendFileSync(draft, `${randomBytes(32).toString('base64url')}\n`);
      try {
        link(draft, file);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'EEXIST') throw error;
        // A file system without hard links. A rename puts the whole file in
        // place at once but would replace a token another ACP already
        // published and holds, so one ACP at a time checks and renames.
        withFileLock(file, () => { if (!fs.existsSync(file)) fs.renameSync(draft, file); });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    } finally {
      fs.rmSync(draft, { force: true });
    }
  }
  return checkToken(fs.readFileSync(file, 'utf8').trim(), `The API token in ${file} (delete the file and ACP makes a new one)`);
}

function holdsToken(request: http.IncomingMessage, token: string): boolean {
  const given = /^Bearer\s+(\S+)$/i.exec(request.headers.authorization ?? '')?.[1];
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Returns a handler that answers the session routes and returns false for any other path. */
export function createSessionsApi(given: Where, deps: SessionDeps, options: { token: string; trusted?: Set<string>; authorized?: (request: http.IncomingMessage) => boolean }) {
  // Requests are answered on one thread: never wait long for a session lock.
  const where: Where = { busyMs: SERVER_BUSY_MS, ...given };
  const trusted = options.trusted ?? new Set<string>();
  return async (request: http.IncomingMessage, response: http.ServerResponse, url: URL): Promise<boolean> => {
    const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    if (parts[0] !== 'api' || parts[1] !== 'sessions' || parts.length > 4) return false;
    const [, , ref, action] = parts;

    if (!(options.authorized ? options.authorized(request) : holdsToken(request, options.token))) {
      response.setHeader('www-authenticate', 'Bearer');
      json(response, 401, { error: `The sessions API needs Authorization: Bearer <token>. The token is in ${path.join(where.dataDir, 'api-token')}, or set it with ACP_API_TOKEN.` });
      return true;
    }

    try {
      if (request.method === 'GET') {
        if (!ref) {
          json(response, 200, { sessions: await listSessions(where, deps, { all: url.searchParams.get('all') === '1' }) });
          return true;
        }
        const { session, turns } = await showSession(where, ref, deps);
        if (!action) { json(response, 200, { ...session, turns }); return true; }
        if (action === 'output') {
          const from = Number(url.searchParams.get('from') ?? 0);
          json(response, 200, { ...readOutput(where.dataDir, session.id, Number.isInteger(from) && from >= 0 ? from : 0), status: session.status });
          return true;
        }
        return false;
      }

      if (request.method === 'POST') {
        const refusal = writeRefusal(request, trusted);
        if (refusal) { json(response, refusal[0], { error: refusal[1] }); return true; }
        const input = await body(request);
        if (!ref) {
          const mode = input.mode ?? 'ask';
          if (mode !== 'ask' && mode !== 'edit') throw new Error('mode must be "ask" or "edit"');
          const files = input.files ?? [];
          if (!Array.isArray(files) || files.some(file => typeof file !== 'string')) throw new Error('files must be a list of paths');
          const timeoutMinutes = input.timeoutMinutes === undefined ? undefined : Number(input.timeoutMinutes);
          if (timeoutMinutes !== undefined && !(timeoutMinutes > 0)) throw new Error('timeoutMinutes must be a positive number');
          const session = await startSession(where, {
            agent: optionalString(input.agent, 'agent') ?? '',
            request: optionalString(input.request, 'request') ?? '',
            name: optionalString(input.name, 'name'),
            model: optionalString(input.model, 'model'),
            mode,
            files: files as string[],
            timeoutMinutes,
          }, deps);
          json(response, 201, session);
          return true;
        }
        if (action === 'messages') { json(response, 200, await sendFollowUp(where, ref, optionalString(input.text, 'text') ?? '', deps)); return true; }
        if (action === 'stop') { json(response, 200, await stopSession(where, ref, deps)); return true; }
        return false;
      }
      return false;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      json(response, statusFor(message), { error: message });
      return true;
    }
  };
}
