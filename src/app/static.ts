// Serves the built web app (`web/dist`) from acp's own server.
//
// Any page path that is not a file gets `index.html`, so a thread's address
// can be opened directly or reloaded. API and sign-in paths are never
// answered with the page: a missing endpoint must look missing.

import fs from 'node:fs';
import type http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
};

/** `web/dist`, found from the sources (`src/app`) or the build (`dist/src/app`). */
export function webDist(): string | undefined {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return [path.resolve(here, '../../web/dist'), path.resolve(here, '../../../web/dist')].find(dir => fs.existsSync(path.join(dir, 'index.html')));
}

const NOT_BUILT = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>acp</title></head>
<body style="font:15px/1.5 system-ui,sans-serif;max-width:560px;margin:15vh auto;padding:0 24px">
<h1 style="font-size:20px">The acp app is not built yet</h1>
<p>From acp's folder, run <code>npm run web:build</code>, then reload this page.</p>
<p>While developing, <code>npm run web:dev</code> serves it with live reload.</p>
</body></html>`;

export function serveWeb(request: http.IncomingMessage, response: http.ServerResponse, url: URL, dist = webDist()): boolean {
  if (request.method !== 'GET' && request.method !== 'HEAD') return false;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/auth/') || url.pathname === '/healthz') return false;
  if (url.pathname === '/preview') {
    response.writeHead(308, {location:'/preview/', 'cache-control':'no-store'});
    response.end();
    return true;
  }
  if (url.pathname.startsWith('/preview/')) {
    response.setHeader('Content-Security-Policy', "worker-src 'none'; child-src 'none'; connect-src 'none'");
    const preview = dist && path.join(dist, 'preview');
    if (!preview || !fs.existsSync(path.join(preview, 'index.html'))) {
      response.writeHead(503, {'content-type':'text/plain; charset=utf-8','cache-control':'no-store'});
      response.end('The ACP preview is not built yet. Run npm run web:build, then reload.');
      return true;
    }
    // Keep the preview in its own static root: a missing preview must never
    // fall back to the live entry and redirect back here indefinitely.
    dist = preview;
    url = new URL(url);
    url.pathname = url.pathname.slice('/preview'.length);
  }
  if (!dist) {
    response.writeHead(200, { 'content-type': TYPES['.html'], 'cache-control': 'no-store' });
    response.end(NOT_BUILT);
    return true;
  }
  const wanted = path.resolve(dist, `.${decodeURIComponent(url.pathname)}`);
  const inside = wanted.startsWith(dist + path.sep);
  const file = inside && fs.existsSync(wanted) && fs.statSync(wanted).isFile() ? wanted : path.join(dist, 'index.html');
  const type = TYPES[path.extname(file)] ?? 'application/octet-stream';
  // Opened before any header is sent, so a file that cannot be read gets an
  // error reply instead of a stream error nobody is listening for.
  let fd: number;
  try {
    fd = fs.openSync(file, 'r');
  } catch {
    response.writeHead(500, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
    response.end('acp could not read this page from web/dist. Build it again with: npm run web:build');
    return true;
  }
  // Built assets carry a content hash in their names, so they never change.
  const cache = file.includes(`${path.sep}assets${path.sep}`) ? 'public, max-age=31536000, immutable' : 'no-store';
  response.writeHead(200, { 'content-type': type, 'cache-control': cache, 'x-content-type-options': 'nosniff' });
  if (request.method === 'HEAD') { fs.closeSync(fd); response.end(); return true; }
  const stream = fs.createReadStream(file, { fd });
  // A read that fails part way can only end this one response.
  stream.on('error', () => response.destroy());
  stream.pipe(response);
  return true;
}
