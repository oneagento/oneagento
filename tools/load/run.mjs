// Load test against a real server process and a fake model (P8-05). See README.md.
//   node tools/load/run.mjs [chat|fanout|mixed|all] [--conversations 100] [--messages 5] [--sockets 100] [--check] [--json]
import { parseArgs } from 'node:util';
import { fakeModel, instance, machine, now, percentiles, sleep } from './lib.mjs';

const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: { conversations: { type: 'string', default: '100' }, messages: { type: 'string', default: '5' }, sockets: { type: 'string', default: '100' }, check: { type: 'boolean', default: false }, json: { type: 'boolean', default: false } },
});
const which = positionals[0] ?? 'all';
const N = Number(opt.conversations);
const M = Number(opt.messages);
const SOCKETS = Number(opt.sockets);
const problems = [];
const report = { machine: machine(), at: new Date().toISOString() };

/** N conversations at once, M messages each, one after the other. Overhead = time to the answer minus the model's own time. */
async function chat(at, model, suffix = '', perMessage = async () => undefined) {
  const overhead = [];
  const total = [];
  const before = await at.memory();
  const started = now();
  await Promise.all(Array.from({ length: N }, async (_, c) => {
    let session;
    for (let m = 0; m < M; m++) {
      const key = `${suffix ? 'x' : 'c'}${c}-${m}`;
      const t = now();
      const r = await at.api('POST', session ? `/api/v2/sessions/${session}/messages` : '/api/v2/messages', { text: `#${key}# hello ${suffix}`, wait: true });
      const took = now() - t;
      if (r.status !== 200) { problems.push(`${key}: HTTP ${r.status} ${JSON.stringify(r.json).slice(0, 200)}`); return; }
      session = r.json.sessionId;
      const answer = await perMessage(session, key, r.json);
      const text = answer ?? r.json.text;
      if (!String(text).startsWith(`re:${key}`)) problems.push(`${key}: got '${String(text).slice(0, 80)}'`);
      if (!answer) {
        total.push(took);
        overhead.push(took - model.spentOn(key));
      }
    }
  }));
  const seconds = (now() - started) / 1000;
  return { conversations: N, messages: N * M, seconds: Math.round(seconds * 10) / 10, perSecond: Math.round((N * M / seconds) * 10) / 10, ...(total.length ? { totalMs: percentiles(total), overheadMs: percentiles(overhead) } : {}), mostModelCallsAtOnce: model.stats.maxOpen, memoryBefore: before, memoryAfter: await at.memory() };
}

/** Many sockets watching one conversation: each must see every stored event once and in order, and the whole text. */
async function fanout(at) {
  const first = await at.api('POST', '/api/v2/messages', { text: '#warm# hello', wait: true });
  const session = first.json.sessionId;
  const seen = Array.from({ length: SOCKETS }, () => ({ seqs: [], text: '', done: 0, at: [] }));
  const sent = [];
  const sockets = [];
  for (let i = 0; i < SOCKETS; i += 25) {
    sockets.push(...await Promise.all(Array.from({ length: Math.min(25, SOCKETS - i) }, (_, k) => {
      const mine = seen[i + k];
      return at.socket((f) => {
        if (f.type === 'snapshot') mine.ready = true;
        if (f.type !== 'event') return;
        if (f.event.seq) mine.seqs.push(f.event.seq);
        if (f.event.type === 'text.delta') mine.text += f.event.payload.text;
        if (f.event.type === 'turn.completed') {
          mine.at.push(now());
          mine.done++;
        }
      });
    })));
  }
  const last = (await at.api('GET', `/api/v2/sessions/${session}/events?since=0`)).json.lastSeq;
  for (const s of sockets) s.send({ type: 'subscribe', sessionId: session, since: last });
  while (!seen.every((s) => s.ready)) await sleep(10);
  const started = now();
  for (let m = 0; m < M; m++) {
    await at.api('POST', `/api/v2/sessions/${session}/messages`, { text: `#f${m}# hello`, wait: true });
    sent.push(now());
  }
  for (let i = 0; i < 200 && !seen.every((s) => s.done === M); i++) await sleep(25);
  const seconds = (now() - started) / 1000;
  const stored = (await at.api('GET', `/api/v2/sessions/${session}/events?since=${last}`)).json.events.map((e) => e.seq);
  seen.forEach((s, i) => {
    if (JSON.stringify(s.seqs) !== JSON.stringify(stored)) problems.push(`socket ${i}: ${s.seqs.length} of ${stored.length} stored events, or out of order`);
    if (s.text !== seen[0].text || !s.text.includes(`re:f${M - 1}`)) problems.push(`socket ${i}: its text differs`);
  });
  const spread = seen.flatMap((s) => s.at).length ? Array.from({ length: M }, (_, m) => Math.max(...seen.map((s) => s.at[m] ?? Infinity)) - Math.min(...seen.map((s) => s.at[m] ?? 0))) : [];
  for (const s of sockets) s.ws.close();
  return { sockets: SOCKETS, messages: M, storedEvents: stored.length, seconds: Math.round(seconds * 10) / 10, firstToLastSocketMs: percentiles(spread) };
}

/** Tool calls that run at once, and ones a person approves over the API while everything else goes on. */
async function mixed(at, model) {
  const time = await chat(at, model, '[time]');
  const waits = [];
  const approve = async (session, key) => {
    const t = now();
    let ask;
    for (let i = 0; i < 400 && !ask; i++) {
      ask = (await at.api('GET', '/api/v2/approvals')).json.approvals.find((a) => a.sessionId === session);
      if (!ask) await sleep(10);
    }
    if (!ask) { problems.push(`${key}: no approval request`); return 'none'; }
    waits.push(now() - t);
    await at.api('POST', `/api/v2/approvals/${ask.approvalId}`, { decision: 'approve_once' });
    for (let i = 0; i < 800; i++) {
      const { messages } = (await at.api('GET', `/api/v2/sessions/${session}/messages?limit=1`)).json;
      const text = messages[0]?.role === 'assistant' ? messages[0].parts.find((p) => p.type === 'text')?.text : undefined;
      if (text?.startsWith('re:')) return text;
      await sleep(20);
    }
    problems.push(`${key}: no answer after the approval`);
    return 'none';
  };
  const n = Math.min(N, 30);
  await Promise.all(Array.from({ length: n }, async (_, i) => {
    const key = `w${i}`;
    const r = await at.api('POST', '/api/v2/messages', { text: `#${key}# hello [write]`, wait: true });
    const text = await approve(r.json.sessionId, key);
    if (!text.startsWith(`re:${key}`)) problems.push(`${key}: got '${text.slice(0, 60)}'`);
  }));
  return { time, approvals: { answered: n, visibleAfterMs: percentiles(waits) } };
}

const model = await fakeModel({ firstMs: 100, chunks: 10, gapMs: 10 });
const at = await instance(model.url);
try {
  if (which === 'chat' || which === 'all') report.chat = await chat(at, model);
  if (which === 'fanout' || which === 'all') {
    model.speed.chunks = 60;
    model.speed.gapMs = 5;
    report.fanout = await fanout(at);
    model.speed.chunks = 10;
    model.speed.gapMs = 10;
  }
  if (which === 'mixed' || which === 'all') report.mixed = await mixed(at, model);
} finally {
  report.exit = await at.stop();
  model.close();
}
// Loose on purpose: CI machines are slow and shared. They catch something breaking, not a few percent.
if (opt.check) {
  if (report.chat && report.chat.overheadMs.p95 > 3000) problems.push(`p95 overhead ${report.chat.overheadMs.p95} ms is over 3000`);
  if (report.chat && report.chat.memoryAfter.heapMb > 200) problems.push(`heap ${report.chat.memoryAfter.heapMb} MB is over 200`);
  if (report.fanout && report.fanout.firstToLastSocketMs.p95 > 2000) problems.push(`the last socket is ${report.fanout.firstToLastSocketMs.p95} ms behind the first`);
}
report.problems = { count: problems.length, first: problems.slice(0, 10) };
console.log(JSON.stringify(report, null, opt.json ? 0 : 2));
process.exitCode = problems.length ? 1 : 0;
