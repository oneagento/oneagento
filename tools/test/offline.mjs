#!/usr/bin/env node
/* global fetch, AbortSignal */
// Runs the tests on a machine that reaches only itself: `npm run test:offline -- [vitest options]`.
// A test that asks the internet for something passes or fails with somebody else's server, and may
// send out what it should not. The block is the operating system's, so it also holds for the
// processes the tests start: sandbox-exec on macOS, a network namespace of its own on Linux (sudo).
import { spawnSync } from 'node:child_process';
import dns from 'node:dns/promises';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const self = fileURLToPath(import.meta.url);
const root = join(dirname(self), '..', '..');
const [first, ...rest] = process.argv.slice(2);

if (first !== '--inside') {
  const command = [process.execPath, self, '--inside', ...process.argv.slice(2)];
  const PROFILE = '(version 1)(allow default)(deny network-outbound)(allow network-outbound (to ip "localhost:*"))(allow network-outbound (to unix-socket))(deny network-outbound (literal "/private/var/run/mDNSResponder"))';
  let r;
  if (process.platform === 'darwin') r = spawnSync('sandbox-exec', ['-p', PROFILE, ...command], { cwd: root, stdio: 'inherit' });
  else if (process.platform === 'linux') {
    // Root makes the namespace and switches its loopback on; the tests run as the user who asked.
    const env = ['PATH', 'HOME', 'CI'].filter((k) => process.env[k]).map((k) => `${k}=${process.env[k]}`);
    r = spawnSync('sudo', ['unshare', '--net', 'sh', '-c', 'ip link set lo up && exec "$@"', 'sh', 'setpriv', `--reuid=${process.getuid()}`, `--regid=${process.getgid()}`, '--clear-groups', 'env', ...env, ...command], { cwd: root, stdio: 'inherit' });
  } else {
    console.error('test:offline: only macOS and Linux can block the network here');
    process.exit(2);
  }
  if (r.error) console.error(`test:offline: ${r.error.message}`);
  process.exit(r.status ?? 1);
}

// A block that does not block would make every test pass for nothing.
const reach = (url) => fetch(url, { signal: AbortSignal.timeout(5_000) }).then(() => true, () => false);
const server = createServer((_req, res) => res.end()).listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const local = await reach(`http://127.0.0.1:${server.address().port}`);
const outside = (await Promise.all([reach('http://1.1.1.1/'), reach('https://registry.npmjs.org/'), dns.lookup('example.com').then(() => true, () => false)])).some(Boolean);
server.closeAllConnections();
server.close();
if (!local || outside) {
  console.error(`test:offline: the network is not blocked as it should be (this machine: ${local ? 'reached' : 'not reached'}, the internet: ${outside ? 'reached' : 'not reached'})`);
  process.exit(2);
}
console.log('test:offline: only this machine can be reached');
process.exit(spawnSync(process.execPath, [join(root, 'node_modules/vitest/vitest.mjs'), 'run', ...rest], { cwd: root, stdio: 'inherit' }).status ?? 1);
