/**
 * A whole instance under random provider and MCP failures (P8-05). The seeds are fixed, so a
 * failure repeats; CHAOS_SEEDS=5 (nightly) or CHAOS_SEED=<n> tries others.
 */
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { authFeature } from '@oneagento/auth';
import { APPROVALS, HUB, INGRESS, TOOLS, engineFeature } from '@oneagento/engine';
import { llmFeature } from '@oneagento/llm';
import { mcpFeature } from '@oneagento/mcp';
import { CONVERSATIONS, DB, PENDING_CALLS } from '@oneagento/store';
import { FaultModelServer, operator, seeded } from '@oneagento/testkit';
import type { ModelRequest, ModelStep } from '@oneagento/testkit';
import { createApp } from '../src/index.ts';
import type { App } from '../src/index.ts';

const MCP = fileURLToPath(new URL('../../mcp/test/fixtures/chaos-server.ts', import.meta.url));
let app: App | undefined;
let servers: FaultModelServer[] = [];
let log = '';
afterEach(async () => {
  await app?.stop();
  app = undefined;
  await Promise.all(servers.map((s) => s.close()));
  servers = [];
});

const lines = () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : []);
const alive = () => lines().filter((l) => l.startsWith('pid ')).map((l) => Number(l.slice(4))).filter((pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
});
const pick = <T,>(rng: () => number, list: readonly T[]): T => list[Math.floor(rng() * list.length)] as T;

const FAULTS: ModelStep[] = [
  { do: 'status', status: 429, headers: { 'retry-after': '0' } }, { do: 'status', status: 500 }, { do: 'status', status: 503 }, { do: 'reset' }, { do: 'hang' },
  { do: 'cut' }, { do: 'cut', text: 'half an' }, { do: 'truncate' }, { do: 'truncate', text: 'half an' }, { do: 'truncate', toolCall: { name: 'wipe', partialArgs: '{"id":"cut' } },
  { do: 'empty' }, { do: 'garbage' }, { do: 'error-event', message: 'Overloaded', code: 502 }, { do: 'error-event', message: 'Overloaded', code: 502, text: 'half' }, { do: 'status', status: 400 },
];

/** Plays the model: asks for tools at random, answers after them, and fails `faultRate` of the time. */
function brain(rng: () => number, faultRate: number) {
  let calls = 0;
  let crashes = 0;
  return (request: ModelRequest): ModelStep => {
    if (rng() < faultRate) return pick(rng, FAULTS);
    const last = request.messages.at(-1);
    const canCall = (request.tools ?? []).some((t) => t.function.name === 'lookup');
    if (last?.role === 'tool' ? rng() < 0.2 : rng() < 0.7) {
      if (!canCall) return { do: 'answer', text: 'the tool is away' };
      const id = `c${++calls}-${Math.floor(rng() * 1e9)}`;
      // A crash takes the server away for a second or more, so the random part has at most two.
      const how = pick(rng, ['ok', 'ok', 'slow', 'throw', 'garbage', 'huge', 'hang', 'crash']);
      const lookup = { name: 'lookup', args: { how: how === 'crash' && ++crashes > 2 ? 'ok' : how, id } };
      return pick<ModelStep>(rng, [
        { do: 'answer', toolCalls: [lookup] },
        { do: 'answer', text: 'let me look', toolCalls: [lookup, { name: 'lookup', args: { how: 'ok', id: `${id}b` } }] },
        { do: 'answer', toolCalls: [{ name: 'wipe', args: { id } }] },
        { do: 'answer', toolCalls: [{ name: 'lookup', args: 0, raw: '{"how": "ok", "id"' }] },
        { do: 'answer', toolCalls: [{ name: 'no_such_tool', args: {} }] },
      ]);
    }
    return { do: 'answer', text: 'all done', ...(rng() < 0.2 ? { trickleMs: 5 } : {}) };
  };
}

/** The first conversation is scripted, so every run has an approval, a crash and an outage whatever the seed and the machine's speed. */
const OPENING = ['opening: wipe', 'opening: crash', 'opening: outage'];
function opening(request: ModelRequest): ModelStep | undefined {
  const asked = JSON.stringify(request.messages.findLast((m) => m.role === 'user')?.content ?? '');
  const what = OPENING.find((o) => asked.includes(o));
  if (!what) return undefined;
  if (what === 'opening: outage') return { do: 'status', status: 503 };
  if (request.messages.at(-1)?.role === 'tool') return { do: 'answer', text: 'all done' };
  return { do: 'answer', toolCalls: [what === 'opening: wipe' ? { name: 'wipe', args: { id: 'opening' } } : { name: 'lookup', args: { how: 'crash', id: 'opening' } }] };
}

async function start(seed: number) {
  const rng = seeded(seed);
  const play = brain(rng, 0.4);
  const main = new FaultModelServer((request) => opening(request) ?? play(request));
  const playBackup = brain(rng, 0.15);
  const backup = new FaultModelServer((request) => (opening(request) ? { do: 'answer', text: 'all done' } : playBackup(request)));
  servers = [main, backup];
  const root = join(mkdtempSync(join(tmpdir(), 'agento-chaos-')), '.agento');
  const made = await createApp({ root, mode: 'server', env: {}, listen: false, logSink: () => undefined, features: [] });
  await made.stop();
  log = join(root, 'mcp.log');
  writeFileSync(join(root, 'agento.yaml'), `
providers:
  - {id: main, type: openai-compatible, base_url: "${await main.listen()}"}
  - {id: backup, type: openai-compatible, base_url: "${await backup.listen()}"}
models:
  - {id: main, provider: main, model: main, context_window: 32000, fallback: [backup]}
  - {id: backup, provider: backup, model: backup, context_window: 32000}
positions: {agent: main}
llm: {timeout_seconds: 0.25, windows: {discovery: false}, retry: {max_attempts: 3, backoff_seconds: [0.002]}, circuit_breaker: {failures: 3, cooldown_seconds: 0.03}}
mcp:
  clients:
    - {id: chaos, command: "${process.execPath}", args: ["${MCP}"], trust: reviewed, call_timeout_ms: 250, env: {CHAOS_LOG: "${log}"}, tools: {wipe: {permission: approval_required}}}
`);
  app = await createApp({ root, mode: 'server', env: {}, listen: false, logSink: () => undefined, features: [authFeature({ adminToken: () => 'chaos-admin-token' }), llmFeature({}), engineFeature(), mcpFeature({ baseDir: root })] });
  expect((await app.start()).failed).toEqual([]);
  await expect.poll(() => app?.kernel.services.get(TOOLS).get('lookup') !== undefined, { timeout: 10_000 }).toBe(true);
  return { app, rng, main, backup };
}

const SEEDS = process.env.CHAOS_SEED ? [Number(process.env.CHAOS_SEED)]
  : process.env.CHAOS_SEEDS ? Array.from({ length: Number(process.env.CHAOS_SEEDS) }, () => Math.floor(Math.random() * 2 ** 31))
    : [1, 20261225];

describe('chaos: every message gets exactly one answer or error, whatever fails', () => {
  it.each(SEEDS)('seed %i', async (seed) => {
    const { app: at, rng, main, backup } = await start(seed);
    const s = at.kernel.services;
    const [store, hub, ingress, pending, approvals] = [s.get(CONVERSATIONS), s.get(HUB), s.get(INGRESS), s.get(PENDING_CALLS), s.get(APPROVALS)];
    const approved = new Set<string>();
    const problems: string[] = [];
    let decide: () => boolean;
    const toolsBack = () => expect.poll(() => s.get(TOOLS).get('lookup') !== undefined, { timeout: 20_000 }).toBe(true);

    /** Waits until nothing of the conversation runs or waits, answering its approvals at random. */
    const settle = async (sessionId: string) => {
      for (let i = 0; i < 60; i++) {
        await hub.idle(sessionId);
        const waiting = await pending.waiting({ sessionId, kind: 'approval' });
        if (!waiting.length) return;
        for (const w of waiting) {
          const yes = decide();
          if (yes) approved.add(w.ref);
          await approvals.resolve(w.ref, yes ? 'approve_once' : 'deny', operator());
        }
      }
      problems.push(`${sessionId} never came to rest`);
    };

    const talk = async (n: number, texts = Array.from({ length: 4 }, (_, m) => `message ${n}.${m}`)) => {
      let sessionId: string | undefined;
      let since = 0;
      for (const text of texts) {
        // Down after a crash: it comes back by itself, and the run goes on with it.
        await toolsBack();
        const receipt = await ingress.receive({ surface: 'api', principal: operator(), content: [{ type: 'text', text }], ...(sessionId ? { target: { sessionId } } : {}) });
        sessionId = receipt.sessionId;
        await settle(sessionId);
        const { events, lastSeq } = await store.eventsSince(sessionId, since, 1000);
        since = lastSeq;
        const ends = events.filter((e) => e.type === 'turn.failed' || e.type === 'turn.cancelled' || (e.type === 'turn.completed' && !(e.payload as { suspended?: boolean }).suspended));
        if (ends.length !== 1) problems.push(`'${text}' ended ${ends.length} times: ${events.map((e) => e.type).join(', ')}`);
        const end = ends[0];
        if (end?.type === 'turn.failed' && !(end.payload as { message: string }).message) problems.push(`'${text}' failed without a reason`);
        if (end?.type === 'turn.completed' && /half/.test((end.payload as { text: string }).text)) problems.push(`'${text}': half an answer passed as a whole one`);
      }
      return sessionId as string;
    };
    decide = () => true;
    await talk(-1, OPENING);
    expect(approved.size).toBe(1);
    expect(lines()).toEqual(expect.arrayContaining(['wipe opening', 'lookup opening']));
    expect(backup.requests.length).toBeGreaterThan(0);
    await toolsBack();
    expect(lines().filter((l) => l.startsWith('pid '))).toHaveLength(2);
    decide = () => rng() < 0.5;
    const sessions = await Promise.all(Array.from({ length: 10 }, (_, n) => talk(n)));

    expect(problems).toEqual([]);
    const turns = await s.get(DB).selectFrom('turns').selectAll().execute();
    expect(turns.length).toBeGreaterThanOrEqual(40);
    expect(turns.filter((t) => t.status === 'running')).toEqual([]);
    for (const id of sessions) {
      expect(await store.pendingCommands(id)).toEqual([]);
      const messages = await store.loadMessages(id);
      expect(messages.filter((x) => x.role === 'user')).toHaveLength(4);
      // Every tool call has its result, and none is still pending.
      const calls = messages.flatMap((x) => x.parts.flatMap((p) => (p.type === 'tool_call' ? [p.callId] : [])));
      const results = messages.flatMap((x) => x.parts.flatMap((p) => (p.type === 'tool_result' ? [[p.callId, p.status] as const] : [])));
      expect(results.map(([c]) => c).sort()).toEqual([...calls].sort());
      expect(results.filter(([, status]) => status === 'pending')).toEqual([]);
    }
    // Nothing ran twice, and nothing gated ran without a yes.
    const ran = lines().filter((l) => /^(lookup|wipe) /.test(l));
    expect(new Set(ran).size).toBe(ran.length);
    expect(ran.filter((l) => l.startsWith('wipe ')).length).toBeLessThanOrEqual(approved.size);
    // Nothing is left open: no model streams, one MCP process at most, none after the stop.
    await expect.poll(() => main.open + backup.open).toBe(0);
    expect(alive().length).toBeLessThanOrEqual(1);
    await at.stop();
    app = undefined;
    await expect.poll(alive, { timeout: 3000 }).toEqual([]);
  }, 60_000);
});
