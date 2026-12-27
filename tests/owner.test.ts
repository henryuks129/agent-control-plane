import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { connectionOwner, lsofEntries, procNetEntries, type Connection } from '../src/app/owner.js';

// Recorded from Linux. Addresses are hex in host (little-endian) byte order.
const tcp4 = `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0100007F:10DD 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 11111 1 0 100 0 0 10 0
   1: 0100007F:CB20 0100007F:10DD 01 00000000:00000000 00:00000000 00000000  1001        0 22222 1 0 20 4 30 10 -1
   3: 0100007F:CB2A 0100007F:10DD 06 00000000:00000000 00:00000000 00000000  1000        0 0 3 0 0 0 0 0 0
   2: 0100007F:10DD 0100007F:CB20 01 00000000:00000000 00:00000000 00000000  1000        0 33333 1 0 20 4 30 10 -1
`;
const tcp6 = `  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000000000000000000001000000:CB21 00000000000000000000000001000000:10DD 01 00000000:00000000 00:00000000 00000000  1000        0 44444 1 0 20 4 30 10 -1
   1: 0000000000000000FFFF00000100007F:CB22 0000000000000000FFFF00000100007F:10DD 01 00000000:00000000 00:00000000 00000000  1002        0 55555 1 0 20 4 30 10 -1
`;

const v4 = (clientPort: number): Connection => ({clientAddress:'127.0.0.1', clientPort, serverAddress:'127.0.0.1', serverPort:4317});

test('reads Linux socket tables, IPv4, IPv6 and mapped addresses', () => {
  const four = procNetEntries(tcp4);
  assert.deepEqual(four[1], {local:['127.0.0.1',0xCB20], remote:['127.0.0.1',4317], uid:1001, state:'01'});
  const six = procNetEntries(tcp6);
  assert.deepEqual(six[0].local, ['::1',0xCB21]);
  // A mapped address is the same endpoint as its IPv4 form.
  assert.deepEqual(six[1].local, ['127.0.0.1',0xCB22]);
});

test('Linux: the exact client end decides, never the server end of the same connection', async () => {
  const files: Record<string,string> = {'/proc/net/tcp':tcp4, '/proc/net/tcp6':tcp6};
  const deps = (uid: number) => ({platform:'linux' as const, uid, readFile:async (file: string) => files[file]});
  // The client end 52000 is owned by 1001; the server's own end (owned by 1000) must not count.
  assert.equal(await connectionOwner(v4(0xCB20), deps(1000)), 'other');
  assert.equal(await connectionOwner(v4(0xCB20), deps(1001)), 'same');
  assert.equal(await connectionOwner({clientAddress:'::1', clientPort:0xCB21, serverAddress:'::1', serverPort:4317}, deps(1000)), 'same');
  assert.equal(await connectionOwner({clientAddress:'::ffff:127.0.0.1', clientPort:0xCB22, serverAddress:'::ffff:127.0.0.1', serverPort:4317}, deps(1000)), 'other');
  // A socket that is closing (06, TIME_WAIT) proves nothing, even with the right owner.
  assert.equal(await connectionOwner(v4(0xCB2A), deps(1000)), 'unknown');
  // Wrong server port, or a connection that is gone: nobody can be shown.
  assert.equal(await connectionOwner({...v4(0xCB20), serverPort:4318}, deps(1001)), 'unknown');
  assert.equal(await connectionOwner(v4(1), deps(1000)), 'unknown');
  // A table that cannot be read is never taken as the same user.
  assert.equal(await connectionOwner(v4(0xCB20), {platform:'linux', uid:1001, readFile:async () => { throw new Error('EACCES'); }}), 'unknown');
});

test('macOS: lsof names the owner only of sockets it can see', async () => {
  const seen = `p700\nu501\nf14\nn127.0.0.1:52000->127.0.0.1:4317\np80\nu501\nf16\nn127.0.0.1:4317->127.0.0.1:52000\n`;
  assert.deepEqual(lsofEntries(seen)[0], {pid:700, uid:501, local:['127.0.0.1',52000], remote:['127.0.0.1',4317]});
  assert.deepEqual(lsofEntries('p9\nu0\nf3\nn[::1]:52001->[::1]:4317\n')[0].local, ['::1',52001]);
  const calls: Array<{file: string; args: string[]}> = [];
  const run = (output: string | Error) => async (file: string, args: string[]) => { calls.push({file, args}); if (output instanceof Error) throw output; return output; };
  assert.equal(await connectionOwner(v4(52000), {platform:'darwin', uid:501, run:run(seen)}), 'same');
  // A full path, the exact client endpoint, and no shell.
  assert.equal(calls[0].file, '/usr/sbin/lsof');
  assert.ok(calls[0].args.includes('-iTCP@127.0.0.1:52000'));
  assert.equal(await connectionOwner(v4(52000), {platform:'darwin', uid:502, run:run(seen)}), 'other');
  // Another user's socket is invisible to a normal user: unknown, not same.
  assert.equal(await connectionOwner(v4(52000), {platform:'darwin', uid:501, run:run(`p80\nu501\nf16\nn127.0.0.1:4317->127.0.0.1:52000\n`)}), 'unknown');
  assert.equal(await connectionOwner(v4(52000), {platform:'darwin', uid:501, run:run(new Error('timed out'))}), 'unknown');
  await connectionOwner({clientAddress:'::1', clientPort:52001, serverAddress:'::1', serverPort:4317}, {platform:'darwin', uid:501, run:run('')});
  assert.ok(calls.at(-1)!.args.includes('-iTCP@[::1]:52001'));
});

test('systems without a proven check answer unknown', async () => {
  assert.equal(await connectionOwner(v4(52000), {platform:'win32', uid:-1}), 'unknown');
  assert.equal(await connectionOwner(v4(52000), {platform:'freebsd', uid:1000}), 'unknown');
});

test('a real connection from this process belongs to this user', {skip: !['linux','darwin'].includes(process.platform)}, async () => {
  for (const host of ['127.0.0.1','::1']) {
    const server = net.createServer();
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, host, resolve));
    const accepted = new Promise<net.Socket>(resolve => server.once('connection', resolve));
    const client = net.connect((server.address() as net.AddressInfo).port, host);
    const socket = await accepted;
    try {
      const connection = {clientAddress:socket.remoteAddress!, clientPort:socket.remotePort!, serverAddress:socket.localAddress!, serverPort:socket.localPort!};
      assert.equal(await connectionOwner(connection), 'same', host);
    } finally { client.destroy(); socket.destroy(); server.close(); }
  }
});
