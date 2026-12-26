// Memory soak (P8-05): conversations are opened, used and deleted, and sockets come and go, for
// --minutes. What is left after a full garbage collection must not keep growing.
import { appendFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { fakeModel, instance, machine, now, sleep } from './lib.mjs';

const { values: opt } = parseArgs({ options: { minutes: { type: 'string', default: '2' }, workers: { type: 'string', default: '20' }, log: { type: 'string' }, 'max-growth-mb': { type: 'string', default: '8' }, json: { type: 'boolean', default: false } } });
const minutes = Number(opt.minutes);
const model = await fakeModel({ firstMs: 5, chunks: 5, gapMs: 2 });
// Conversations leave memory quickly, so what stays behind is a leak and not a cache doing its work.
const at = await instance(model.url, { yaml: 'engine: {actor_idle_seconds: 2}\nretention: {events: {keep: 200, days: 1}}\nlogging: {level: warn}\n' });
const problems = [];
const samples = [];
const counts = { messages: 0, conversations: 0, deleted: 0, sockets: 0, toolCalls: 0 };
const started = now();
const end = started + minutes * 60_000;
let paused = false;
let active = 0;

async function worker(w) {
  for (let i = 0; now() < end; i++) {
    while (paused) await sleep(20);
    active++;
    try {
      let session;
      const socket = i % 4 === 0 ? await at.socket() : undefined;
      if (socket) counts.sockets++;
      for (let m = 0; m < 3; m++) {
        const key = `k${w}-${i}-${m}`;
        const r = await at.api('POST', session ? `/api/v2/sessions/${session}/messages` : '/api/v2/messages', { text: `#${key}# hello ${m === 1 ? '[time]' : ''}`, wait: true });
        if (r.status !== 200 || !r.json.text.startsWith(`re:${key}`)) { problems.push(`${key}: ${r.status} ${JSON.stringify(r.json).slice(0, 160)}`); break; }
        if (!session) socket?.send({ type: 'subscribe', sessionId: r.json.sessionId, since: 0 });
        session = r.json.sessionId;
        counts.messages++;
        if (m === 1) counts.toolCalls++;
      }
      counts.conversations++;
      socket?.ws.close();
      if (session && i % 2) {
        const { status } = await at.api('DELETE', `/api/v2/sessions/${session}`);
        if (status === 204) counts.deleted++;
        else problems.push(`deleting ${session}: HTTP ${status}`);
      }
    } catch (err) {
      problems.push(String(err));
      if (problems.length > 50) return;
    } finally {
      active--;
    }
  }
}

/** Memory with the server at rest: no turn running and idle conversations let go. */
async function sample() {
  paused = true;
  while (active) await sleep(20);
  await sleep(3500);
  const m = await at.memory();
  samples.push({ minute: Math.round(((now() - started) / 60_000) * 10) / 10, ...m, messages: counts.messages });
  if (opt.log) appendFileSync(opt.log, `${JSON.stringify(samples.at(-1))}\n`);
  paused = false;
}

const work = Promise.all(Array.from({ length: Number(opt.workers) }, (_, w) => worker(w)));
const every = Math.max(12_000, (minutes * 60_000) / 20);
await sleep(Math.min(20_000, every));
while (now() < end - 8000) {
  await sample();
  await sleep(every);
}
await work;
await sample();
const exit = await at.stop();
model.close();

// The first third is warming up (compiled code, prepared statements, caches). After it, a line through
// the rest says how much a run of this length adds.
const rest = samples.slice(Math.floor(samples.length / 3));
const mean = (f) => rest.reduce((n, s) => n + f(s), 0) / rest.length;
const [mx, my] = [mean((s) => s.messages), mean((s) => s.heapMb)];
const slope = rest.reduce((n, s) => n + (s.messages - mx) * (s.heapMb - my), 0) / (rest.reduce((n, s) => n + (s.messages - mx) ** 2, 0) || 1);
const growthMb = Math.round(slope * (rest.at(-1).messages - rest[0].messages) * 10) / 10;
if (growthMb > Number(opt['max-growth-mb'])) problems.push(`the heap grew by ${growthMb} MB after warming up`);
console.log(JSON.stringify({ machine: machine(), minutes, ...counts, heapGrowthMb: growthMb, bytesPerMessage: Math.round(slope * 1048576), first: samples[0], last: samples.at(-1), exit, problems: { count: problems.length, first: problems.slice(0, 10) } }, null, opt.json ? 0 : 2));
process.exitCode = problems.length ? 1 : 0;
