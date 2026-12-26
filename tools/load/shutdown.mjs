/* global fetch */
// Shutdown under load (P8-05): SIGTERM (or --kill for SIGKILL) while many turns run and more messages wait.
// --rounds N does it N more times at random moments while the server is still catching up.
// Then the same data is started again, and every message must have been answered exactly once.
import { parseArgs } from 'node:util';
import { fakeModel, instance, machine, now, sleep } from './lib.mjs';

const { values: opt } = parseArgs({ options: { conversations: { type: 'string', default: '60' }, sockets: { type: 'string', default: '30' }, kill: { type: 'boolean', default: false }, rounds: { type: 'string', default: '0' }, json: { type: 'boolean', default: false } } });
const N = Number(opt.conversations);
const BUDGET_MS = 8000; // server.shutdown_budget_ms
const problems = [];
const model = await fakeModel({ firstMs: 400, chunks: 40, gapMs: 100 });
const at = await instance(model.url);

const watching = await Promise.all(Array.from({ length: Number(opt.sockets) }, async () => {
  const got = { told: false };
  const s = await at.socket((f) => { if (f.type === 'server_shutdown') got.told = true; });
  return { got, s };
}));
// One message runs in each conversation, a second one waits behind it, and some conversations have just begun.
const sent = [];
await Promise.all(Array.from({ length: N }, async (_, c) => {
  await sleep((c % 10) * 80);
  const first = await at.api('POST', '/api/v2/messages', { text: `#s${c}-0# hello` });
  if (first.status !== 202) return void problems.push(`s${c}-0: HTTP ${first.status}`);
  sent.push({ session: first.json.sessionId, key: `s${c}-0` });
  if (c % 2) {
    const second = await at.api('POST', `/api/v2/sessions/${first.json.sessionId}/messages`, { text: `#s${c}-1# hello` });
    if (second.status === 202) sent.push({ session: first.json.sessionId, key: `s${c}-1` });
  }
}));
await sleep(500);
const busy = model.stats.open;
const stopping = now();
const exit = await at.stop(opt.kill ? 'SIGKILL' : 'SIGTERM');
const stopMs = Math.round(now() - stopping);
if (!opt.kill) {
  if (stopMs > BUDGET_MS + 1500) problems.push(`it took ${stopMs} ms to stop; the budget is ${BUDGET_MS}`);
  if (exit.code !== 0) problems.push(`exit ${JSON.stringify(exit)}`);
  await sleep(100);
  const untold = watching.filter((w) => !w.got.told).length;
  if (untold) problems.push(`${untold} of ${watching.length} sockets were not told`);
}

const signal = opt.kill ? 'SIGKILL' : 'SIGTERM';
Object.assign(model.speed, { firstMs: 60, chunks: 5, gapMs: 10 });
for (let r = 0; r < Number(opt.rounds); r++) {
  await at.start();
  await sleep(Math.random() * 250);
  await at.stop(signal);
}
Object.assign(model.speed, { firstMs: 20, chunks: 3, gapMs: 1 });
await at.start();
const texts = (m) => m.parts.filter((p) => p.type === 'text').map((p) => p.text).join('');
const answers = new Map();
const states = {};
for (let round = 0; round < 80; round++) {
  answers.clear();
  for (const session of new Set(sent.map((s) => s.session))) {
    const { messages } = (await at.api('GET', `/api/v2/sessions/${session}/messages?limit=100`)).json;
    for (const m of messages) if (m.role === 'assistant') { const k = /^re:([\w-]+)/.exec(texts(m))?.[1]; if (k) answers.set(k, (answers.get(k) ?? 0) + 1); }
    states[session] = (await at.api('GET', `/api/v2/sessions/${session}`)).json;
  }
  if (sent.every((s) => answers.has(s.key)) && Object.values(states).every((s) => !s.busy)) break;
  await sleep(100);
}
for (const { key, session } of sent) {
  const n = answers.get(key) ?? 0;
  if (n !== 1) problems.push(`${key} was answered ${n} times (${session}, ${states[session]?.state})`);
}
const stuck = Object.values(states).filter((s) => s.busy || s.state === 'running').length;
if (stuck) problems.push(`${stuck} conversations are still running`);
const health = await fetch(`${at.base}/health`).then((r) => r.json());
await at.stop();
model.close();
console.log(JSON.stringify({ machine: machine(), signal, rounds: Number(opt.rounds), messages: sent.length, runningAtTheSignal: busy, stopMs, exit, healthAfter: health.health, problems: { count: problems.length, first: problems.slice(0, 12) } }, null, opt.json ? 0 : 2));
process.exitCode = problems.length ? 1 : 0;
