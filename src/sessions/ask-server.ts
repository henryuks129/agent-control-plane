// The question tool, served by the turn's own worker (ADR-0009 §10).
//
// An agent normally starts the tool as a program and talks to it over standard
// input and output. The desktop app's binary passes neither on Windows, so
// there the worker answers the same messages on this computer's loopback
// address, for as long as its turn goes on.

import { randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { handleMessage } from '../mcp/server.js';
import { askTool, type AskedBy, type ServedTool } from './ask.js';

// More than eight questions of the longest kind, with their choices.
const MAX_BODY = 256 * 1024;

/** Undefined when nothing can be served: the agent then runs without the tool. */
export function serveAsk(by: AskedBy): Promise<ServedTool | undefined> {
  const tools = [askTool(by)];
  // The address is the key: it is new for every turn and given to its agent alone.
  const secret = `/${randomBytes(24).toString('hex')}`;
  const server = http.createServer((request, response) => {
    const end = (status: number, body?: object) => { response.writeHead(status, body && { 'content-type': 'application/json' }); response.end(body && JSON.stringify(body)); };
    // Agents send no Origin; a web page cannot leave it out.
    if (request.headers.origin !== undefined) return end(403);
    if (request.url !== secret) return end(404);
    if (request.method !== 'POST') return end(405);
    const pieces: Buffer[] = [];
    let size = 0;
    request.on('data', (piece: Buffer) => {
      size += piece.length;
      if (size <= MAX_BODY) pieces.push(piece);
    });
    request.on('end', () => {
      if (size > MAX_BODY) return end(413);
      let message;
      try { message = JSON.parse(Buffer.concat(pieces).toString('utf8')); } catch { return end(400); }
      if (!message || typeof message !== 'object' || Array.isArray(message)) return end(400);
      const reply = handleMessage(message, { root: process.cwd(), dataDir: by.dataDir }, tools);
      end(reply ? 200 : 202, reply);
    });
  });
  // The worker ends when its work does, whoever still holds a connection.
  server.unref();
  return new Promise(resolve => {
    // Kept for later errors too, which would otherwise end the worker.
    server.on('error', () => resolve(undefined));
    server.listen(0, '127.0.0.1', () => resolve({
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}${secret}`,
      close: () => { server.close(); server.closeAllConnections(); },
    }));
  });
}
