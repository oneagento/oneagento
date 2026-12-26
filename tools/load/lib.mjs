/* global fetch, setTimeout, performance */
// Shared by the load tools: a fake model with a known speed, a real server process, and numbers.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as tcpServer } from 'node:net';
import { cpus, tmpdir } from 'node:os';
import { join } from 'node:path';
import { URL, fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const REPO = fileURLToPath(new URL('../..', import.meta.url));
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const now = () => performance.now();

/**
 * An OpenAI-compatible model that takes `firstMs`, then streams `chunks` parts `gapMs` apart. It
 * keeps the time each call really took on its side, so what is left is OneAgento's own.
 * Text with `[time]` or `[write]` makes it call that tool first.
 */
export async function fakeModel({ firstMs = 100, chunks = 10, gapMs = 10 } = {}) {
  const speed = { firstMs, chunks, gapMs };
  const spent = new Map();
  const stats = { calls: 0, open: 0, maxOpen: 0 };
  const server = createServer(async (req, res) => {
    const started = now();
    let body = '';
    for await (const c of req) body += c;
    if (!req.url.endsWith('/chat/completions')) return void res.writeHead(404).end('{}');
    const { model, messages } = JSON.parse(body);
    const n = ++stats.calls;
    stats.maxOpen = Math.max(stats.maxOpen, ++stats.open);
    res.once('close', () => stats.open--);
    const last = messages.at(-1);
    // Engine notes reach a model as user text too: the message with a key is the one a person sent.
    const user = messages.filter((m) => m.role === 'user').map((m) => JSON.stringify(m.content)).findLast((t) => /#[\w-]+#/.test(t)) ?? '';
    const key = /#([\w-]+)#/.exec(user)?.[1];
    await sleep(speed.firstMs);
    if (res.destroyed) return;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (choice, extra = {}) => res.write(`data: ${JSON.stringify({ id: `c${n}`, object: 'chat.completion.chunk', created: 0, model, choices: choice ? [{ index: 0, finish_reason: null, ...choice }] : [], ...extra })}\n\n`);
    const tool = last.role === 'tool' ? undefined : user.includes('[time]') ? ['get_current_time', {}] : user.includes('[write]') ? ['write_file', { file_path: `out/${key}.txt`, content: 'x' }] : undefined;
    if (tool) send({ delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_0', type: 'function', function: { name: tool[0], arguments: JSON.stringify(tool[1]) } }] } });
    else {
      for (let i = 0; i < speed.chunks; i++) {
        if (i) await sleep(speed.gapMs);
        if (res.destroyed) return;
        send({ delta: { role: 'assistant', content: i ? ` w${i}` : `re:${key}` } });
      }
    }
    send({ delta: {}, finish_reason: tool ? 'tool_calls' : 'stop' });
    send(undefined, { usage: { prompt_tokens: 100, completion_tokens: speed.chunks, total_tokens: 100 + speed.chunks } });
    res.end('data: [DONE]\n\n');
    if (key) spent.set(key, (spent.get(key) ?? 0) + now() - started);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${server.address().port}/v1`, stats, speed,
    /** Milliseconds the model itself spent on the message with this key. */
    spentOn: (key) => spent.get(key) ?? 0,
    close: () => { server.closeAllConnections(); server.close(); },
  };
}

export async function freePort() {
  const s = tcpServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

/** Servers that still run. They end with this script, also when it fails or is stopped half-way. */
const running = new Set();
process.on('exit', () => running.forEach((child) => child.kill('SIGKILL')));
for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) process.on(signal, () => process.exit(code));

/** An instance in a temp folder, run as its own process. `start()` again after a stop continues with the same data. */
export async function instance(modelUrl, { yaml = '' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'agento-load-'));
  const home = join(dir, '.agento');
  const port = await freePort();
  mkdirSync(join(dir, 'work'));
  mkdirSync(home);
  writeFileSync(join(home, 'agento.yaml'), `server: {port: ${port}, requests_per_minute_per_address: 0}
workspace: {roots: ["${join(dir, 'work')}"]}
providers: [{id: fake, type: openai-compatible, base_url: "${modelUrl}"}]
models: [{id: main, provider: fake, model: fake, context_window: 200000}]
positions: {agent: main}
llm: {windows: {discovery: false}}
memory: {enabled: false}
${yaml}`);
  const base = `http://127.0.0.1:${port}`;
  let token = ''; // made by the instance on its first start
  const at = {
    dir, base, port, child: undefined, exited: undefined,
    async start() {
      const out = openSync(join(dir, 'server.log'), 'a');
      at.child = spawn(process.execPath, [...(process.env.LOAD_PROF ? ['--cpu-prof', `--cpu-prof-dir=${process.env.LOAD_PROF}`] : []), '--expose-gc', '--import', join(REPO, 'tools/load/probe.mjs'), join(REPO, 'packages/cli/bin/agento.mjs'), 'run', '--mode', 'server'], {
        cwd: dir, env: { PATH: process.env.PATH, HOME: process.env.HOME, AGENTO_HOME: home, LOAD_PROBE: join(dir, 'probe.json'), ...(process.env.LOAD_SNAPSHOTS ? { LOAD_SNAPSHOTS: process.env.LOAD_SNAPSHOTS } : {}) }, stdio: ['ignore', out, out],
      });
      const child = at.child;
      running.add(child);
      child.once('exit', () => running.delete(child));
      at.exited = new Promise((r) => at.child.once('exit', (code, signal) => r({ code, signal })));
      for (let i = 0; i < 200; i++) {
        if (at.child.exitCode !== null) break;
        if (await fetch(`${base}/health/ready`).then((r) => r.ok, () => false)) {
          token = readFileSync(join(home, 'state', 'admin-token'), 'utf8').trim();
          return at;
        }
        await sleep(50);
      }
      throw new Error(`the server did not start:\n${readFileSync(join(dir, 'server.log'), 'utf8').slice(-2000)}`);
    },
    async api(method, path, body) {
      const res = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
      const text = await res.text();
      return { status: res.status, json: text ? JSON.parse(text) : undefined };
    },
    /** Resident memory now, and the heap that is left after a full collection, in MB. */
    async memory() {
      const file = join(dir, 'probe.json');
      const before = existsSync(file) ? readFileSync(file, 'utf8') : '';
      at.child.kill('SIGUSR2');
      for (let i = 0; i < 1200 && (!existsSync(file) || readFileSync(file, 'utf8') === before); i++) await sleep(25);
      const heap = JSON.parse(readFileSync(file, 'utf8'));
      const rss = Number(execFileSync('ps', ['-o', 'rss=', '-p', String(at.child.pid)]).toString()) / 1024;
      return { rssMb: Math.round(rss), heapMb: Math.round((heap.heapUsed / 1048576) * 10) / 10, externalMb: Math.round((heap.external / 1048576) * 10) / 10, loopDelayMs: heap.loop };
    },
    /** A signed-in v2 socket. `on(frame)` sees every frame. */
    async socket(on = () => undefined) {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/v2/ws`, 'agento.v2');
      const frames = { closed: undefined };
      ws.on('message', (d) => on(JSON.parse(String(d))));
      ws.on('close', (code) => (frames.closed = code));
      ws.on('error', () => undefined);
      await new Promise((resolve, reject) => {
        ws.once('open', () => ws.send(JSON.stringify({ type: 'auth', token })));
        ws.on('message', (d) => JSON.parse(String(d)).type === 'ready' && resolve());
        ws.once('close', () => reject(new Error('the socket closed before it was ready')));
      });
      return { ws, frames, send: (f) => ws.send(JSON.stringify(f)) };
    },
    async stop(signal = 'SIGTERM') {
      if (at.child?.exitCode === null && at.child.signalCode === null) at.child.kill(signal);
      return at.exited;
    },
  };
  return at.start();
}

export function percentiles(values) {
  const v = [...values].sort((a, b) => a - b);
  const p = (q) => (v.length ? Math.round(v[Math.min(v.length - 1, Math.floor(q * v.length))] * 10) / 10 : null);
  return { n: v.length, p50: p(0.5), p95: p(0.95), p99: p(0.99), max: p(1) };
}

export const machine = () => `${cpus()[0]?.model ?? 'unknown CPU'}, ${cpus().length} cores, Node ${process.version}`;
