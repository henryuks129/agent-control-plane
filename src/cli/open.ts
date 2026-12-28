// `acp open`: opens the running acp in a browser with a single-use code, for
// browsers acp cannot match to this user (Windows for now, Docker).
//
// The code never goes on a command line, where every account can read it
// with `ps`. It is written to a page only this user can read, the browser is
// given that page's path, and the page sends it on with the code in the
// address's fragment, which browsers send to no server and no Referer.
import { execFile } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { placeOf, proofOf } from '../app/access.js';

export type Launch = (file: string) => Promise<void>;

export async function openAcp(base: string, token: string, deps: {say: (line: string) => void; launch?: Launch; linger?: number; lookup?: (host: string) => Promise<{address: string; family: number}>}): Promise<number> {
  // The secret is never sent. Another account can listen on this port while
  // acp is not running; it would then learn nothing, and get no proof back.
  const target = new URL(base);
  // Browsers open the workspace only at a loopback name.
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)) {
    deps.say(`acp listens on ${target.hostname} alone, and browsers open the workspace only at 127.0.0.1 or localhost. Set ACP_UI_HOST to 127.0.0.1, or to 0.0.0.0 to keep ${target.hostname} too.`);
    return 1;
  }
  const port = target.port || (target.protocol === 'https:' ? '443' : '80');
  // The proof names the address asked, so "localhost" is resolved here once
  // and that address is used throughout: the answer must come from it.
  if (target.hostname === 'localhost') {
    const {address, family} = await (deps.lookup ?? lookup)('localhost').catch(() => ({address:'127.0.0.1', family:4}));
    // The browser gate takes only these two (src/app/access.ts): a code sent
    // anywhere else would be refused after both proofs passed.
    if (address !== '127.0.0.1' && address !== '::1') {
      deps.say(`localhost is ${address} here, where browsers cannot open the workspace. Set ACP_UI_HOST to 127.0.0.1, start acp again, then run \`acp open\`.`);
      return 1;
    }
    target.hostname = family === 6 ? `[${address}]` : address;
    base = target.origin;
  }
  const place = placeOf(target.hostname, port);
  // Never follow a redirect: the answer must come from the address and port asked, and a redirect is "not your ACP".
  const post = (route: string, headers: Record<string,string>) => fetch(`${base}${route}`, {method:'POST', redirect:'manual', headers:{'content-type':'application/json', ...headers}, body:'{}', signal:AbortSignal.timeout(5000)});
  const mine = randomBytes(24).toString('base64url');
  let challenge: Response;
  try { challenge = await post('/api/access/challenge', {'x-acp-challenge':mine}); }
  catch {
    deps.say(`acp is not running at ${base}. Start it with \`acp start\`, then run \`acp open\` again.`);
    return 1;
  }
  if (challenge.status === 404) { deps.say(`acp at ${base} serves a public address, so it does not open browsers with a code.`); return 1; }
  const offered = challenge.ok ? await challenge.json().catch(() => ({})) as {nonce?: unknown; proof?: unknown} : {};
  const expected = Buffer.from(proofOf(token, 'server', place, mine));
  const given = Buffer.from(typeof offered.proof === 'string' ? offered.proof : '');
  if (typeof offered.nonce !== 'string' || given.length !== expected.length || !timingSafeEqual(given, expected)) {
    deps.say(`What answers at ${base} is not your ACP (it may be another one, with its own data folder, or another program). Nothing was sent to it and no browser was opened.`);
    return 1;
  }
  const response = await post('/api/access/code', {'x-acp-nonce':offered.nonce, 'x-acp-proof':proofOf(token, 'client', place, offered.nonce)}).catch(() => undefined);
  if (!response?.ok) { deps.say(`acp at ${base} did not give a code${response ? ` (it answered ${response.status})` : ''}. Run \`acp open\` again.`); return 1; }
  const {code, expiresIn} = await response.json() as {code: string; expiresIn: number};
  const address = `${base}/#acp-code=${code}`;
  if (!deps.launch) {
    deps.say(`Open this address in your browser within ${Math.round(expiresIn / 60)} minutes. It works once:\n${address}`);
    return 0;
  }
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-open-'));
  try {
    fs.chmodSync(folder, 0o700);
    const file = path.join(folder, 'open.html');
    fs.writeFileSync(file, `<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>Opening acp</title><script>location.replace(${JSON.stringify(address)})</script><p>Opening acp…</p>\n`, {mode:0o600, flag:'wx'});
    try { await deps.launch(file); }
    catch {
      deps.say(`No browser could be opened. Open this address within ${Math.round(expiresIn / 60)} minutes. It works once:\n${address}`);
      return 0;
    }
    deps.say('Opened acp in your browser.');
    // Give the browser time to read the page before it is removed.
    await new Promise(resolve => setTimeout(resolve, deps.linger ?? 15_000));
    return 0;
  } finally { fs.rmSync(folder, {recursive:true, force:true}); }
}

/** This system's own opener, by full path and without a shell; none in a container. */
export function systemLaunch(env: NodeJS.ProcessEnv = process.env, platform = process.platform): Launch | undefined {
  if (env.ACP_OPEN_COMMAND?.trim()) return undefined;
  const opener = platform === 'darwin' ? '/usr/bin/open'
    : platform === 'win32' ? path.join(env.SystemRoot ?? 'C:\\Windows', 'explorer.exe')
    : ['/usr/bin/xdg-open', '/usr/local/bin/xdg-open', '/bin/xdg-open'].find(file => fs.existsSync(file));
  if (!opener) return undefined;
  return file => new Promise((resolve, reject) => execFile(opener, [file], {timeout:10_000, windowsHide:true}, error => {
    // explorer.exe reports 1 even when it opened the page.
    if (error && !(platform === 'win32' && error.code === 1)) reject(error); else resolve();
  }));
}

/** Where a browser on this computer reaches the server, whatever address it listens on. */
export function localBase(host: string, port: number): string {
  const name = ['0.0.0.0', '::', ''].includes(host) ? '127.0.0.1' : host.includes(':') ? `[${host}]` : host;
  return `http://${name}:${port}`;
}
