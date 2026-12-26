// One instance token protects project data and agent control, including streaming reads.
import { timingSafeEqual } from 'node:crypto';
import type http from 'node:http';

export function accessGate(token: string) {
  const expected = Buffer.from(token);
  return (request: http.IncomingMessage, response: http.ServerResponse, url: URL): boolean => {
    if (!url.pathname.startsWith('/api/')) return false;
    response.setHeader('cache-control', 'no-store');
    const supplied = /^Bearer\s+(\S+)$/i.exec(request.headers.authorization ?? '')?.[1];
    const value = Buffer.from(supplied ?? '');
    if (!supplied || value.length !== expected.length || !timingSafeEqual(value, expected)) {
      response.writeHead(401, { 'content-type': 'application/json', 'www-authenticate': 'Bearer' });
      response.end(JSON.stringify({error:'This ACP instance needs its access token.'}));
      return true;
    }
    if (url.pathname === '/api/access') {
      response.writeHead(200, {'content-type':'application/json'});
      response.end(JSON.stringify({authorized:true}));
      return true;
    }
    return false;
  };
}
