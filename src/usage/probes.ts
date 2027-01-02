// Asks the agents themselves how much of their plan is used.
//
// Only through what each tool offers its own users: a tool's own command or
// the files it writes for its user. ACP never reads a token and never calls a
// vendor's private endpoint with the user's sign-in.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launchFor } from '../process/launch.js';
import { agentEnv } from '../providers/detect.js';
import { codexLogReadings, codexReadings, type UsageReading } from './readings.js';

/**
 * Starts a program that speaks JSON-RPC, one message per line, sends it
 * `requests`, and returns every message it printed until `done` saw the last
 * one it needs. Passed in, so tests can stand in for the real program.
 */
export type RpcSession = (binary: string, args: string[], requests: object[], done: (message: Record<string, unknown>) => boolean, timeoutMs: number) => Promise<Array<Record<string, unknown>>>;

export const rpcSession: RpcSession = (binary, args, requests, done, timeoutMs) =>
  new Promise((resolve, reject) => {
    const launch = launchFor(binary, args);
    // Without ACP_API_TOKEN, as for every agent ACP starts.
    const child = spawn(launch.file, launch.args, { env: agentEnv(), windowsVerbatimArguments: launch.windowsVerbatimArguments, stdio: ['pipe', 'pipe', 'ignore'] });
    const messages: Array<Record<string, unknown>> = [];
    let buffer = '';
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // Standard input is closed only now: Codex's app server stops on end
      // of input before it has answered, so it has to stay open until then.
      child.stdin.end();
      child.kill();
      if (error) reject(error); else resolve(messages);
    };
    const timer = setTimeout(() => finish(new Error(`${binary} did not answer within ${timeoutMs} ms`)), timeoutMs);
    child.on('error', error => finish(error));
    child.on('close', () => finish(new Error(`${binary} stopped before it answered`)));
    child.stdin.on('error', () => {});
    child.stdout.on('data', chunk => {
      buffer += chunk;
      let newline: number;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        try {
          const message = JSON.parse(line) as Record<string, unknown>;
          messages.push(message);
          if (done(message)) return finish();
        } catch { /* a log line, not a message */ }
      }
    });
    for (const request of requests) child.stdin.write(`${JSON.stringify(request)}\n`);
  });

const APP_SERVER_TIMEOUT_MS = 20_000;

/**
 * Codex answers `account/rateLimits/read` from its app server (marked
 * experimental by Codex) with the plan's 5-hour and weekly windows, live,
 * without running a task. Returns nothing when Codex is missing, signed out,
 * or answers in a shape ACP does not know.
 */
export async function probeCodex(deps: { rpc: RpcSession; now: () => Date }): Promise<UsageReading[]> {
  try {
    const messages = await deps.rpc('codex', ['app-server'], [
      { id: 1, method: 'initialize', params: { clientInfo: { name: 'acp', title: 'ACP', version: '0.3.1' } } },
      { method: 'initialized' },
      { id: 2, method: 'account/rateLimits/read' },
    ], message => message.id === 2, APP_SERVER_TIMEOUT_MS);
    const answer = messages.find(message => message.id === 2);
    return codexReadings(answer?.result, deps.now(), 'Codex app server');
  } catch {
    return [];
  }
}

// A busy session log grows to many megabytes; the last readings are at its end.
const TAIL_BYTES = 512 * 1024;

function tail(file: string): string {
  const handle = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(handle).size;
    const length = Math.min(size, TAIL_BYTES);
    const bytes = Buffer.alloc(length);
    fs.readSync(handle, bytes, 0, length, size - length);
    return bytes.toString('utf8');
  } finally {
    fs.closeSync(handle);
  }
}

/** Newest first: Codex names folders by date and files by start time. */
function newestLogs(sessions: string, limit: number): string[] {
  const found: string[] = [];
  const walk = (dir: string) => {
    if (found.length >= limit) return;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries.sort((a, b) => b.name.localeCompare(a.name))) {
      if (found.length >= limit) return;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.jsonl')) found.push(full);
    }
  };
  walk(sessions);
  return found;
}

export const defaultCodexHome = () => process.env.CODEX_HOME || path.join(os.homedir(), '.codex');

/**
 * The plan's windows as Codex last wrote them to its session log, used when
 * the app server cannot answer. Dated when Codex wrote them, so an old
 * reading looks old.
 */
export function readCodexLog(codexHome: string): UsageReading[] {
  let newest: UsageReading[] = [];
  // A session started earlier can still be running and writing, so the last
  // reading of each of the newest few files is compared by its own time.
  for (const file of newestLogs(path.join(codexHome, 'sessions'), 5)) {
    let text: string;
    // A log can vanish or be unreadable between listing and reading; the
    // others may still hold a reading.
    try { text = tail(file); } catch { continue; }
    for (const line of text.split('\n').reverse()) {
      // Cheap test first: most lines are long transcripts.
      if (!line.includes('"rate_limits"')) continue;
      const readings = codexLogReadings(line);
      if (!readings.length) continue;
      if (!newest.length || readings[0].checkedAt > newest[0].checkedAt) newest = readings;
      break;
    }
  }
  return newest;
}
