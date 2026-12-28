// Which system user owns the other end of a loopback connection. Only used
// when a browser session is created: another account on this computer can
// reach 127.0.0.1 too, and a session lets acp's agents run programs as this
// user. Every doubt answers 'unknown'; only a matching owner answers 'same'.
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';

export type Owner = 'same' | 'other' | 'unknown';
export interface Connection { clientAddress: string; clientPort: number; serverAddress: string; serverPort: number }
type Endpoint = [address: string, port: number];

/** One spelling per address: no brackets or zone, and IPv4-mapped IPv6 as plain IPv4. */
function canonical(address: string): string {
  const bare = address.trim().replace(/^\[|\]$/g, '').replace(/%.*$/, '').toLowerCase();
  if (!bare.includes(':')) return bare;
  let host: string;
  try { host = new URL(`http://[${bare}]/`).hostname.slice(1, -1); } catch { return bare; }
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (!mapped) return host;
  const [high, low] = [parseInt(mapped[1], 16), parseInt(mapped[2], 16)];
  return [high >> 8, high & 255, low >> 8, low & 255].join('.');
}

/** Linux keeps each 32-bit word of an address in host (little-endian) byte order. */
function procAddress(hex: string): string {
  const bytes: number[] = [];
  for (let word = 0; word < hex.length; word += 8) {
    const chunk = hex.slice(word, word + 8);
    for (let i = 6; i >= 0; i -= 2) bytes.push(parseInt(chunk.slice(i, i + 2), 16));
  }
  if (bytes.length === 4) return bytes.join('.');
  const groups: string[] = [];
  for (let i = 0; i < 16; i += 2) groups.push(((bytes[i] << 8) | bytes[i + 1]).toString(16));
  return canonical(groups.join(':'));
}

export function procNetEntries(text: string): Array<{local: Endpoint; remote: Endpoint; uid: number; state: string}> {
  const entries = [];
  for (const line of text.split('\n').slice(1)) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 8) continue;
    const [local, remote] = [fields[1], fields[2]].map(value => value.split(':'));
    if (local.length !== 2 || remote.length !== 2) continue;
    entries.push({local:[procAddress(local[0]), parseInt(local[1], 16)] as Endpoint, remote:[procAddress(remote[0]), parseInt(remote[1], 16)] as Endpoint, uid:Number(fields[7]), state:fields[3]});
  }
  return entries;
}

function endpoint(text: string): Endpoint | undefined {
  const match = /^(.*):(\d+)$/.exec(text);
  return match ? [canonical(match[1]), Number(match[2])] : undefined;
}

/** `lsof -F pun`: a process line (p), its user (u), then one name (n) per file. */
export function lsofEntries(text: string): Array<{pid: number; uid: number; local: Endpoint; remote: Endpoint}> {
  const entries = [];
  let pid = NaN, uid = NaN;
  for (const line of text.split('\n')) {
    if (line.startsWith('p')) { pid = Number(line.slice(1)); uid = NaN; }
    else if (line.startsWith('u')) uid = Number(line.slice(1));
    else if (line.startsWith('n')) {
      const [from, to] = line.slice(1).split('->');
      const local = endpoint(from ?? ''), remote = endpoint(to ?? '');
      if (local && remote && Number.isInteger(pid) && Number.isInteger(uid)) entries.push({pid, uid, local, remote});
    }
  }
  return entries;
}

const same = (a: Endpoint, b: Endpoint) => a[0] === b[0] && a[1] === b[1];

/** The client's own socket: its local end is the client and its remote end is us, never our accepted socket. */
function decide(owners: Array<{local: Endpoint; remote: Endpoint; uid: number}>, connection: Connection, uid: number): Owner {
  const client: Endpoint = [canonical(connection.clientAddress), connection.clientPort];
  const server: Endpoint = [canonical(connection.serverAddress), connection.serverPort];
  const found = owners.filter(entry => same(entry.local, client) && same(entry.remote, server));
  if (found.length === 0) return 'unknown';
  return found.every(entry => entry.uid === uid) ? 'same' : 'other';
}

type Run = (file: string, args: string[]) => Promise<string>;
const run: Run = (file, args) => new Promise((resolve, reject) => {
  // A full path and no shell, so neither PATH nor the address can change what runs.
  execFile(file, args, {timeout:2000, maxBuffer:1 << 20, windowsHide:true}, (error, stdout) => {
    // lsof exits 1 when nothing matched; the empty answer then means unknown.
    if (error && !(typeof error.code === 'number' && error.code === 1 && !stdout)) return reject(error);
    resolve(stdout);
  });
});

export async function connectionOwner(connection: Connection, deps: {platform?: NodeJS.Platform; uid?: number; readFile?: (file: string) => Promise<string>; run?: Run} = {}): Promise<Owner> {
  const platform = deps.platform ?? process.platform;
  const uid = deps.uid ?? process.getuid?.() ?? -1;
  if (uid < 0 || !Number.isInteger(connection.clientPort) || !Number.isInteger(connection.serverPort)) return 'unknown';
  try {
    if (platform === 'linux') {
      const read = deps.readFile ?? (file => fs.readFile(file, 'utf8'));
      const tables = await Promise.all(['/proc/net/tcp', '/proc/net/tcp6'].map(file => read(file).catch(() => '')));
      if (tables.every(table => !table)) return 'unknown';
      // 01 is ESTABLISHED: a socket that is closing does not prove anything.
      return decide(tables.flatMap(procNetEntries).filter(entry => entry.state === '01'), connection, uid);
    }
    if (platform === 'darwin') {
      const address = canonical(connection.clientAddress);
      const target = address.includes(':') ? `[${address}]` : address;
      const output = await (deps.run ?? run)('/usr/sbin/lsof', ['-nP', '-w', '-sTCP:ESTABLISHED', `-iTCP@${target}:${connection.clientPort}`, '-F', 'pun']);
      return decide(lsofEntries(output), connection, uid);
    }
  } catch { return 'unknown'; }
  // Windows: netstat and tasklist print translated words, and the check has
  // not yet run on a real Windows machine. Until it has, browsers there use a code.
  return 'unknown';
}
