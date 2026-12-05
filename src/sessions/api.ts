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

import type http from 'node:http';
// Writes are checked by writeRefusal (src/cli/guard.ts): JSON only, never from another site.
import { writeRefusal } from '../cli/guard.js';
import { listSessions, readOutput, sendFollowUp, showSession, startSession, stopSession, type SessionDeps, type Where } from './service.js';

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
  if (/still working|already working|already exists|thread is closed/.test(message)) return 409;
  return 400;
}

/** Returns a handler that answers the session routes and returns false for any other path. */
export function createSessionsApi(where: Where, deps: SessionDeps, trusted: Set<string> = new Set()) {
  return async (request: http.IncomingMessage, response: http.ServerResponse, url: URL): Promise<boolean> => {
    const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    if (parts[0] !== 'api' || parts[1] !== 'sessions' || parts.length > 4) return false;
    const [, , ref, action] = parts;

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
