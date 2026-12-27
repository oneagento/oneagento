import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { EngineEvent } from '@oneagento/contracts';
import { silentLogger } from '@oneagento/kernel';
import { ConversationStore, PendingCalls, SessionLeaseStore, migrate, openDb } from '@oneagento/store';
import type { Db, SessionLeases } from '@oneagento/store';
import { FakeClock, FakeLlm, operator, testDsn } from '@oneagento/testkit';
import type { ScriptStep } from '@oneagento/testkit';
import { AgentCatalog, ApprovalService, EventBus, EventSink, Ingress, SessionHub, ToolPipeline, ToolRegistry, defineTool } from '../src/index.ts';

/**
 * Two replicas (hubs, each with its own bus, as separate processes would have) on one database
 * (ADR 0030 step 4). The model is shared so a script reads in the order turns happen.
 */
let db: Db;
let clock: FakeClock;
let store: ConversationStore;
let pending: PendingCalls;
let llm: FakeLlm;
let ran: string[];
let gates: Map<string, () => void>;
const replicas: Replica[] = [];

interface Replica {
  name: string;
  hub: SessionHub;
  ingress: Ingress;
  events: EngineEvent[];
  leases: SessionLeases;
}

function replica(name: string, opts: { ttlMs?: number; leaseRenewMs?: number; adoptEveryMs?: number; leases?: (l: SessionLeases) => SessionLeases } = {}): Replica {
  const bus = new EventBus();
  const events: EngineEvent[] = [];
  bus.subscribeAll((e) => events.push(e));
  const sink = new EventSink(store, bus, clock);
  const registry = new ToolRegistry();
  registry.add(defineTool({
    name: 'slow', description: 'Waits until released.', input: z.object({ tag: z.string() }), meta: { group: 'util', modes: ['r'], criticality: 'low', permission: 'auto' },
    execute: async ({ tag }, ctx) => {
      await new Promise<void>((resolve, reject) => {
        gates.set(tag, resolve);
        ctx.signal.addEventListener('abort', () => reject(new Error('stopped')));
      });
      ran.push(`${name}:${tag}`);
      return 'done';
    },
  }));
  const config: Record<string, unknown> = { 'agents.default': 'assistant' };
  const agents = new AgentCatalog({ get: <T,>(path: string) => config[path] as T });
  const holder: { hub?: SessionHub } = {};
  const approvals = new ApprovalService({ pending, store, clock, ttlMs: 60_000, submit: async (sessionId, command) => void (await holder.hub?.submit(sessionId, command)) });
  const pipeline = new ToolPipeline({ registry, approvals, clock });
  const base = new SessionLeaseStore(db, { replica: name, ...(opts.ttlMs ? { ttlMs: opts.ttlMs } : {}) });
  const leases = opts.leases ? opts.leases(base) : base;
  const hub = new SessionHub({
    store, pending, events: sink, llm, registry, pipeline, approvals, agents, clock, logger: silentLogger, leases,
    leaseRenewMs: opts.leaseRenewMs ?? 20, adoptEveryMs: opts.adoptEveryMs ?? 60_000,
  });
  holder.hub = hub;
  const r = { name, hub, ingress: new Ingress({ hub, store, agents, clock }), events, leases };
  replicas.push(r);
  return r;
}

beforeEach(async () => {
  db = openDb({ dsn: testDsn() });
  await migrate(db);
  clock = new FakeClock(1_000_000);
  store = new ConversationStore(db, () => clock.now());
  pending = new PendingCalls(db, () => clock.now());
  llm = new FakeLlm();
  ran = [];
  gates = new Map();
});
afterEach(async () => {
  for (const r of replicas.splice(0)) await r.hub.stop();
  await db.destroy();
});

const script = (...steps: ScriptStep[]) => llm.push(...steps);
const say = (r: Replica, text: string, sessionId?: string) =>
  r.ingress.receive({ surface: 'web', principal: operator(), content: [{ type: 'text', text }], ...(sessionId ? { target: { sessionId } } : {}) });
const roles = async (sessionId: string) => (await store.loadMessages(sessionId)).map((m) => m.role);
const until = async (check: () => boolean | Promise<boolean>, ms = 3000) => {
  const end = Date.now() + ms;
  while (!(await check()) && Date.now() < end) await new Promise((r) => setTimeout(r, 5));
  expect(await check()).toBe(true);
};
const turns = (r: Replica) => r.events.filter((e) => e.type === 'turn.started').length;
const settled = async (p: Promise<unknown>) => Promise.race([p.then(() => true), new Promise((r) => setTimeout(() => r(false), 100))]);

describe('session leases', () => {
  it('a message stored on one replica while another runs the session is run there, once; idle waits for it', async () => {
    const a = replica('a');
    const b = replica('b');
    script({ toolCalls: [{ name: 'slow', args: { tag: 'one' } }] }, { text: 'one done' }, { text: 'two done' });
    const first = await say(a, 'one');
    await until(() => gates.has('one'));
    expect(await a.leases.holder(first.sessionId)).toBe('a');

    await say(b, 'two', first.sessionId);
    const waiting = b.hub.idle(first.sessionId);
    expect(await settled(waiting)).toBe(false);
    expect(b.hub.isBusy(first.sessionId)).toBe(false);

    gates.get('one')?.();
    await waiting;
    expect(await roles(first.sessionId)).toEqual(['user', 'assistant', 'tool', 'assistant', 'user', 'assistant']);
    expect(turns(a)).toBe(2);
    expect(turns(b)).toBe(0);
    expect(await store.pendingCommands(first.sessionId)).toEqual([]);
    // Let go once done: the next message runs where it arrives.
    expect(await a.leases.holder(first.sessionId)).toBeUndefined();
    script({ text: 'three done' });
    await say(b, 'three', first.sessionId);
    await b.hub.idle(first.sessionId);
    expect(turns(b)).toBe(1);
  });

  it('a cancel asked on another replica stops the running turn', async () => {
    const a = replica('a');
    const b = replica('b');
    script({ toolCalls: [{ name: 'slow', args: { tag: 'x' } }] }, { text: 'never' });
    const s = await say(a, 'start');
    await until(() => gates.has('x'));
    expect(b.hub.cancel(s.sessionId)).toBe(false);
    expect(await b.hub.requestCancel(s.sessionId)).toBe(true);
    await until(() => a.events.some((e) => e.type === 'turn.cancelled'));
    await b.hub.idle(s.sessionId);
    expect((await store.getSession(s.sessionId))?.state).toBe('idle');
    // Nothing running any more: nothing to stop.
    expect(await b.hub.requestCancel(s.sessionId)).toBe(false);
  });

  it('a compaction asked on another replica gets the result from the one that ran it', async () => {
    const a = replica('a');
    const b = replica('b');
    script({ toolCalls: [{ name: 'slow', args: { tag: 'c' } }] }, { text: 'done' });
    const s = await say(a, 'start');
    await until(() => gates.has('c'));
    const result = b.hub.compact(s.sessionId);
    expect(await settled(result)).toBe(false);
    gates.get('c')?.();
    // No context manager in this setup: the replica that ran it says so.
    expect(await result).toEqual({ status: 'noop', reason: 'compaction is not available' });
  });

  it('a replica that loses the lease stops the turn and leaves the rest to others', async () => {
    let refuse = false;
    const a = replica('a', { leases: (l) => ({ ...bind(l), renew: async (ids) => (refuse ? { lost: [...ids], cancel: [] } : l.renew(ids)) }) });
    const b = replica('b');
    script({ toolCalls: [{ name: 'slow', args: { tag: 'l' } }] }, { text: 'one again by b' }, { text: 'two by b' });
    const s = await say(a, 'one');
    await say(a, 'two', s.sessionId);
    await until(() => gates.has('l'));
    refuse = true;
    await until(() => a.events.some((e) => e.type === 'turn.cancelled'));
    await until(async () => !a.hub.isBusy(s.sessionId));
    // Neither is lost: 'one' was cut off and 'two' was not taken. Both wait for whoever takes the session next.
    expect((await store.pendingCommands(s.sessionId)).map((i) => i.command.t)).toEqual(['user_message', 'user_message']);
    await b.hub.idle(s.sessionId);
    expect(turns(b)).toBe(2);
    expect(await roles(s.sessionId)).toContain('assistant');
  });

  it('a replica that stopped renewing is taken over: its turn is noted as cut off, its queue runs elsewhere', async () => {
    // a never renews (as if it hung or died), so its lease runs out.
    const a = replica('a', { ttlMs: 80, leaseRenewMs: 60_000 });
    // As after a restart, the message that was cut off runs again once, after the note.
    script({ toolCalls: [{ name: 'slow', args: { tag: 'dead' } }] }, { text: 'one again by b' }, { text: 'two by b' });
    const s = await say(a, 'one');
    await say(a, 'two', s.sessionId);
    await until(() => gates.has('dead'));
    // Still held: b's boot recovery leaves it alone.
    const b = replica('b', { adoptEveryMs: 20 });
    expect(await b.hub.recover()).toEqual({ crashedTurns: 0, resumedSessions: 0, staleCommands: 0 });
    await until(async () => (await store.loadMessages(s.sessionId)).some((m) => m.role === 'system_event' && m.meta?.eventKind === 'recovery'));
    await b.hub.idle(s.sessionId);
    expect(turns(b)).toBe(2);
    const texts = (await store.loadMessages(s.sessionId)).filter((m) => m.role === 'assistant').map((m) => m.parts.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join(''));
    expect(texts.slice(-2)).toEqual(['one again by b', 'two by b']);
  });

  it('stopping lets go of every lease, and leaves queued commands for later', async () => {
    const a = replica('a');
    script({ toolCalls: [{ name: 'slow', args: { tag: 's' } }] }, { text: 'one again' }, { text: 'later' });
    const s = await say(a, 'one');
    await say(a, 'two', s.sessionId);
    await until(() => gates.has('s'));
    await a.hub.stop();
    expect(await a.leases.holder(s.sessionId)).toBeUndefined();
    // The one that was running and the one behind it.
    expect((await store.pendingCommands(s.sessionId)).length).toBe(2);
    const b = replica('b');
    await b.hub.recover();
    await b.hub.idle(s.sessionId);
    expect((await store.loadMessages(s.sessionId)).at(-1)?.parts[0]).toMatchObject({ text: 'later' });
  });
});

/** The lease store's methods bound, so a test can replace one. */
function bind(l: SessionLeases): SessionLeases {
  return {
    replica: l.replica, claim: (id) => l.claim(id), renew: (ids) => l.renew(ids), release: (id) => l.release(id), releaseAll: () => l.releaseAll(),
    holder: (id) => l.holder(id), requestCancel: (id) => l.requestCancel(id), clearCancel: (ids) => l.clearCancel(ids), orphans: (n) => l.orphans(n),
  };
}
