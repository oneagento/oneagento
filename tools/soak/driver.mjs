/* global fetch, setTimeout, setInterval, clearInterval, URL */
// Real-process soak driver: runs the server, kills it with SIGKILL at random, restarts it,
// and keeps adding one-off schedules and heartbeat notes. Writes driver.json for the checker.
import { spawn } from 'node:child_process';
import { appendFileSync, openSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const S = process.env.SOAK_DIR;
if (!S) throw new Error('set SOAK_DIR to the soak folder (see tools/soak/README.md)');
const REPO = fileURLToPath(new URL('../..', import.meta.url));
const BASE = `http://127.0.0.1:${process.env.SOAK_PORT ?? 14191}`;
const TOKEN = process.env.SOAK_TOKEN ?? 'soak-admin-token';
const MINUTES = Number(process.env.SOAK_MINUTES ?? 150);
const DRAIN_MS = Number(process.env.SOAK_DRAIN_S ?? 600) * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (a, b) => a + Math.random() * (b - a);
const log = (m) => appendFileSync(join(S, 'driver.log'), `${new Date().toISOString()} ${m}\n`);

const state = { startedAt: Date.now(), kills: 0, starts: 0, oneOffs: [], notes: 0, apiErrors: 0, endedAt: 0, lastKillAt: 0, pauses: [] };
const save = () => writeFileSync(join(S, 'driver.json'), JSON.stringify(state, null, 2));
// The machine sleeping freezes every process; a clock jump marks it, so the checker can allow for it.
let tickAt = Date.now();
const watch = setInterval(() => {
  const now = Date.now();
  if (now - tickAt > 5_000) {
    state.pauses.push({ from: tickAt, to: now });
    log(`machine asleep ${Math.round((now - tickAt) / 1000)} s`);
  }
  tickAt = now;
}, 1_000);

async function api(method, path, body) {
  const res = await fetch(`${BASE}${path}`, { method, headers: { authorization: `Bearer ${TOKEN}`, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : undefined };
}

function start() {
  const out = openSync(join(S, 'server.log'), 'a');
  const child = spawn(process.execPath, [join(REPO, 'packages/cli/bin/agento.mjs'), 'run', '--mode', 'server'], { cwd: REPO, env: { ...process.env, AGENTO_HOME: join(S, '.agento') }, stdio: ['ignore', out, out] });
  state.starts++;
  log(`start pid=${child.pid}`);
  return child;
}

async function ready() {
  for (let i = 0; i < 120; i++) {
    try {
      if ((await fetch(`${BASE}/health/ready`)).status === 200) return true;
    } catch { /* not yet */ }
    await sleep(500);
  }
  return false;
}

async function work(untilMs) {
  let nextNote = Date.now() + rand(30_000, 150_000);
  while (Date.now() < untilMs) {
    try {
      const r = await api('POST', '/api/v2/schedules', { description: `one-off ${state.oneOffs.length + 1}: write a one-line status`, inSeconds: Math.round(rand(20, 400)) });
      if (r.status === 201) state.oneOffs.push({ id: r.json.id, fireAt: r.json.nextFireAt });
      else { state.apiErrors++; log(`create ${r.status} ${JSON.stringify(r.json)}`); }
      if (Date.now() > nextNote) {
        const n = await api('POST', '/api/v2/heartbeat/notes', { text: `disk at ${Math.round(rand(40, 99))}%` });
        if (n.status === 201) state.notes++;
        else { state.apiErrors++; log(`note ${n.status}`); }
        nextNote = Date.now() + rand(30_000, 150_000);
      }
    } catch (err) {
      state.apiErrors++;
      log(`api error ${err}`);
    }
    save();
    await sleep(rand(15_000, 60_000));
  }
}

const deadline = state.startedAt + MINUTES * 60_000;
while (Date.now() < deadline) {
  const child = start();
  if (!(await ready())) log('not ready in 60 s');
  await work(Math.min(deadline, Date.now() + rand(3, 10) * 60_000));
  child.kill('SIGKILL');
  state.kills++;
  state.lastKillAt = Date.now();
  log(`SIGKILL pid=${child.pid}`);
  save();
  await sleep(rand(0, 45_000));
}
// Drain: no new work, no kills; everything due should run.
const last = start();
await ready();
await sleep(DRAIN_MS);
last.kill('SIGTERM');
await new Promise((r) => last.once('exit', r));
state.endedAt = Date.now();
clearInterval(watch);
save();
log('done');
