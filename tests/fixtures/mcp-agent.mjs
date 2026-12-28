// A stand-in for an agent such as Codex that starts the MCP servers it is
// given with -c, as Codex does: it waits for each server's answer no longer
// than the startup_timeout_sec it was given, then does its turn either way.
import { spawn } from 'node:child_process';

const settings = {};
const args = process.argv.slice(2);
for (let at = 0; at < args.length; at++) {
  if (args[at] !== '-c') continue;
  const [, name, key, value] = /^mcp_servers\.([^.]+)\.([a-z_]+)=(.*)$/s.exec(args[++at]) ?? [];
  if (!name) continue;
  // JSON reads every value acp writes: TOML basic strings, arrays of them, numbers.
  (settings[name] ??= {})[key] = key === 'env' ? Object.fromEntries([...value.matchAll(/(\w+)=("(?:[^"\\]|\\.)*")/g)].map(([, k, v]) => [k, JSON.parse(v)])) : JSON.parse(value);
}
const said = [];
for (const [name, server] of Object.entries(settings)) {
  const started = Date.now();
  const child = spawn(server.command, server.args, { env: { ...process.env, ...server.env }, stdio: ['pipe', 'pipe', 'ignore'] });
  const answer = await new Promise(resolve => {
    const timer = setTimeout(() => resolve('timed out'), server.startup_timeout_sec * 1000);
    child.on('error', () => { clearTimeout(timer); resolve('could not start'); });
    child.on('exit', () => { clearTimeout(timer); resolve('exited'); });
    child.stdout.once('data', () => { clearTimeout(timer); resolve('answered'); });
    child.stdin.on('error', () => {});
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) + '\n');
  });
  child.kill('SIGKILL');
  said.push(`${name}: ${answer} after ${Math.round((Date.now() - started) / 1000)} s`);
}
process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: `Done. ${said.join('; ')}` } }) + '\n');
