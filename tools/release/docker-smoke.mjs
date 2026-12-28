#!/usr/bin/env node
/* global fetch, setTimeout */
// Starts a built image the way the guide says, under stricter settings than most people use (no
// writable system folders, no privileges), and uses it.
//
//   npm run release:docker-smoke -- --image agento:dev [--full] [--version X] [--context colima]
//
// Containers and the volume are named agento-smoke-<random> and removed at the end.
import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const { values: opts } = parseArgs({
  options: { image: { type: 'string', default: 'agento:dev' }, full: { type: 'boolean', default: false }, version: { type: 'string', default: '0.0.0' }, context: { type: 'string' } },
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const prefix = opts.context ? ['--context', opts.context] : [];
const docker = (args, { input, timeout = 60_000 } = {}) => new Promise((done) => {
  const p = execFile('docker', [...prefix, ...args], { timeout, maxBuffer: 20_000_000 }, (err, stdout, stderr) => done({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout, stderr, text: `${stdout}${stderr}` }));
  p.stdin.end(input ?? '');
});

const id = `agento-smoke-${randomBytes(3).toString('hex')}`;
const made = [];
/** `docker run` with everything taken away that the agent does not need. */
const STRICT = ['--read-only', '--tmpfs', '/tmp', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges'];
const start = async (name, args = [], command = []) => {
  made.push(name);
  const r = await docker(['run', '-d', '--name', name, ...STRICT, ...args, opts.image, ...command]);
  passed(r, 'docker run');
};
const clean = () => {
  for (const args of [['rm', '-f', ...made], ['volume', 'rm', '-f', id]]) {
    try {
      execFileSync('docker', [...prefix, ...args], { stdio: 'ignore' });
    } catch {
      // nothing was made
    }
  }
};
process.on('exit', clean);
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => process.exit(130));

let failures = 0;
async function check(name, fn) {
  const t = Date.now();
  let line = 'ok  ';
  let note;
  try {
    note = (await fn()) ?? '';
  } catch (err) {
    failures++;
    line = 'FAIL';
    note = err.message;
  }
  console.log(`${line} ${name} (${((Date.now() - t) / 1000).toFixed(1)} s)${note ? `: ${note}` : ''}`);
}
const expect = (ok, text) => {
  if (!ok) throw new Error(text);
};
const passed = (r, what) => expect(r.code === 0, `${what} ended with ${r.code}:\n${r.text.slice(-3000)}`);
const agento = (...args) => docker(['exec', id, 'agento', ...args]);
const state = async (name) => JSON.parse((await docker(['inspect', '-f', '{{json .State}}', name])).stdout);
/** Waits for Docker's own health check to say healthy. */
const healthy = async (name) => {
  for (const until = Date.now() + 40_000; ; await sleep(250)) {
    const s = await state(name);
    if (s.Health?.Status === 'healthy') return;
    expect(s.Running && Date.now() < until, `${name} is ${s.Status}, ${s.Health?.Status}:\n${(await docker(['logs', name])).text.slice(-3000)}`);
  }
};
const url = async () => `http://${(await docker(['port', id, '14014/tcp'])).stdout.trim().split('\n')[0]}`;
const health = async () => {
  const token = (await docker(['exec', id, 'cat', '/data/state/admin-token'])).stdout.trim();
  return (await fetch(`${await url()}/health`, { headers: { authorization: `Bearer ${token}` } })).json();
};

// A model that answers inside the container's own network, so nothing here needs a key or the internet.
const MODEL = `require('http').createServer(async (q, s) => { let b = ''; for await (const c of q) b += c; const model = JSON.parse(b || '{}').model; s.writeHead(200, { 'content-type': 'text/event-stream' }); const send = (o) => s.write('data: ' + JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 0, model, ...o }) + '\\n\\n'); send({ choices: [{ index: 0, delta: { role: 'assistant', content: 'Smoke answer.' }, finish_reason: null }] }); send({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }); s.end('data: [DONE]\\n\\n'); }).listen(9099, '127.0.0.1')`;
const ORPHANS = `const { spawn } = require('child_process'); spawn('sh', ['-c', 'for i in 1 2 3; do (sleep 0.2 &) ; done']); setTimeout(() => {}, 100)`;
const DEAD = `const fs = require('fs'); console.log(fs.readdirSync('/proc').filter((d) => /^\\d+$/.test(d)).filter((d) => { try { return / Z /.test(fs.readFileSync('/proc/' + d + '/stat', 'utf8')); } catch { return false; } }).length)`;

const everyPlugin = readdirSync(join(root, 'plugins')).map((d) => JSON.parse(readFileSync(join(root, 'plugins', d, 'package.json'), 'utf8')).name);
// The desktop tools are for the computer somebody sits at, never for a server (ADR 0020).
const plugins = opts.full ? everyPlugin.filter((n) => n !== '@oneagento/tools-desktop') : [];

await check('the image is set up as it should be', async () => {
  const r = await docker(['image', 'inspect', '-f', '{{json .}}', opts.image]);
  passed(r, 'docker image inspect');
  const { Config: c, Size } = JSON.parse(r.stdout);
  expect(c.User === 'node', `it runs as '${c.User}'`);
  expect(c.Healthcheck && c.StopSignal === 'SIGTERM' && c.Volumes?.['/data'] && c.ExposedPorts?.['14014/tcp'], `health check, stop signal, volume or port is missing: ${JSON.stringify(c)}`);
  const files = (await docker(['run', '--rm', '--entrypoint', 'sh', opts.image, '-c', 'ls -A /app; ls -d /app/plugins/* 2>/dev/null; find /app -not -path "*/node_modules/*" \\( -name ".env*" -o -name "secrets.env" -o -name test -o -name .git -o -name .npm-cache \\)'])).stdout.trim().split('\n');
  const extra = files.filter((f) => !['LICENSE', 'node_modules', 'package.json', 'packages', ...(opts.full ? ['plugins'] : [])].includes(f) && !(opts.full && plugins.some((p) => f === `/app/plugins/${p.slice('@oneagento/'.length)}`)));
  expect(!extra.length, `it has files it should not have: ${extra.join(', ')}`);
  expect(files.includes('LICENSE'), 'the licence is missing');
  return `${Math.round(Size / 1e6)} MB`;
});
await check('it starts under strict settings and is healthy', async () => {
  await start(id, ['-p', '127.0.0.1::14014', '-v', `${id}:/data`]);
  await healthy(id);
  expect((await fetch(`${await url()}/health/ready`)).ok, 'it is not ready');
  const h = await health();
  expect(h.version === opts.version, `it says version ${h.version}, not ${opts.version}`);
});
await check('a second container on the same volume is refused', async () => {
  await start(`${id}-second`, ['-v', `${id}:/data`]);
  const r = await docker(['wait', `${id}-second`], { timeout: 20_000 });
  const { text } = await docker(['logs', `${id}-second`]);
  expect(r.stdout.trim() === '2' && text.includes('already running on /data'), `it ended with '${r.stdout.trim()}': ${text.slice(-2000)}`);
});
await check('a data folder it may not write to is explained', async () => {
  const r = await docker(['run', '--rm', '--tmpfs', '/data:uid=0,gid=0,mode=0755', opts.image]);
  expect(r.code === 2 && /^agento: cannot write to \/data\S* \(EACCES\).*uid 1000/.test(r.stderr), `it said: ${r.text.slice(-2000)}`);
});
await check('with a configuration and a model it answers', async () => {
  const config = `providers: [{ id: local, type: openai-compatible, base_url: "http://127.0.0.1:9099/v1" }]\nmodels: [{ id: main, provider: local, model: smoke }]\npositions: { agent: main }\nplugins: ${JSON.stringify(plugins)}\n`;
  passed(await docker(['exec', '-i', id, 'sh', '-c', 'cat > /data/agento.yaml'], { input: config }), 'writing agento.yaml');
  passed(await docker(['restart', id]), 'docker restart');
  await healthy(id);
  await start(`${id}-model`, ['--network', `container:${id}`, '--no-healthcheck', '--entrypoint', 'node'], ['-e', MODEL]);
  await sleep(500);
  const r = await agento('task', 'Say something');
  passed(r, 'agento task');
  expect(r.stdout.includes('Smoke answer.'), `the answer was ${r.text}`);
});
if (opts.full) {
  await check(`all ${plugins.length} server plugins load, and ffmpeg is there`, async () => {
    const list = JSON.parse((await agento('plugin', 'list', '--json')).stdout).plugins;
    const off = list.filter((p) => p.status !== 'loaded');
    expect(list.length === plugins.length && !off.length, `not loaded: ${JSON.stringify(off)} of ${list.length}`);
    // Redis has no server here.
    const failed = (await health()).components.filter((c) => c.status === 'failed' && !/redis/.test(c.component));
    expect(!failed.length, `failed: ${JSON.stringify(failed)}`);
    passed(await docker(['exec', id, 'node', '-e', "fetch('http://127.0.0.1:14014/').then(async r=>process.exit(r.ok&&(await r.text()).includes('<div id=\"root\">')?0:1),()=>process.exit(1))"]), 'the web app');
    passed(await docker(['exec', id, 'ffmpeg', '-version']), 'ffmpeg');
  });
}
await check('commands that leave children behind leave no dead processes', async () => {
  passed(await docker(['exec', id, 'node', '-e', ORPHANS]), 'node');
  await sleep(700);
  const left = (await docker(['exec', id, 'node', '-e', DEAD])).stdout.trim();
  expect(left === '0', `${left} are left`);
});
await check('it stops in time, and starts again with its data', async () => {
  const token = (await docker(['exec', id, 'cat', '/data/state/admin-token'])).stdout;
  await docker(['kill', id]);
  passed(await docker(['start', id]), 'docker start after a kill');
  await healthy(id);
  expect((await docker(['exec', id, 'cat', '/data/state/admin-token'])).stdout === token && token, 'the admin token changed');
  const t = Date.now();
  passed(await docker(['stop', id]), 'docker stop');
  const s = await state(id);
  expect(s.ExitCode === 0, `it ended with ${s.ExitCode}:\n${(await docker(['logs', id])).text.slice(-2000)}`);
  return `stopped in ${((Date.now() - t) / 1000).toFixed(1)} s`;
});
console.log(`docker smoke: ${failures} errors`);
process.exit(failures ? 1 : 0);
