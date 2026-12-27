/**
 * Stopping and crashing at awkward moments (found by the P8-05 shutdown-under-load run): every
 * message is answered once in the end, and an approved tool runs at most once.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { silentLogger } from '@oneagento/kernel';
import { ConversationStore, PendingCalls, migrate, openDb } from '@oneagento/store';
import type { Db } from '@oneagento/store';
import { FakeClock, FakeLlm, operator, testDsn } from '@oneagento/testkit';
import type { ScriptStep } from '@oneagento/testkit';
import type { EngineEvent } from '@oneagento/contracts';
import { AgentCatalog, ApprovalService, EventBus, EventSink, Ingress, SessionHub, ToolPipeline, ToolRegistry, defineTool } from '../src/index.ts';

let db: Db;
const clock = new FakeClock(1_000_000);
let ran: string[];
let gate: { reached: Promise<void>; open(): void };
let events: EngineEvent[];
let current: ReturnType<typeof boot>;

/** One life of the engine over the same database. */
function boot(script: ScriptStep[]) {
  const store = new ConversationStore(db, () => clock.now());
  const pending = new PendingCalls(db, () => clock.now());
  const registry = new ToolRegistry();
  let reached: () => void = () => undefined;
  let release: () => void = () => undefined;
  gate = { reached: new Promise((r) => (reached = r)), open: () => release() };
  const wait = (signal: AbortSignal) => new Promise<void>((resolve, reject) => {
    release = resolve;
    signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true });
    reached();
  });
  const add = (name: string, permission: 'auto' | 'approval_required') => registry.add(defineTool({
    name, description: 'x', input: z.object({}), meta: { group: 'util', modes: ['x'], criticality: 'high', permission },
    execute: async (_a, ctx) => { ran.push(name); await wait(ctx.signal); return `${name} done`; },
  }));
  add('slow', 'auto');
  add('pay', 'approval_required');
  const bus = new EventBus();
  bus.subscribeAll((e) => events.push(e));
  const holder: { hub?: SessionHub } = {};
  const approvals = new ApprovalService({ pending, store, clock, ttlMs: 60_000, submit: async (s, c) => void (await holder.hub?.submit(s, c)) });
  const agents = new AgentCatalog({ get: <T,>(path: string) => ({ 'agents.default': 'assistant', 'agents.catalog': [] } as Record<string, unknown>)[path] as T });
  const llm = new FakeLlm(script);
  const hub = new SessionHub({ store, pending, events: new EventSink(store, bus, clock), llm, registry, pipeline: new ToolPipeline({ registry, approvals, clock }), approvals, agents, clock, logger: silentLogger });
  holder.hub = hub;
  const ingress = new Ingress({ hub, store, agents, clock });
  const say = (text: string, sessionId?: string) => ingress.receive({ surface: 'web', principal: operator(), content: [{ type: 'text', text }], ...(sessionId ? { target: { sessionId } } : {}) });
  return { store, pending, approvals, llm, hub, say };
}
/** What a conversation holds, briefly. */
const story = async (sessionId: string) => (await current.store.loadMessages(sessionId)).map((m) => `${m.role}${m.meta.eventKind ? `/${m.meta.eventKind}` : ''}: ${m.parts.map((p) => (p.type === 'text' ? p.text.slice(0, 40) : p.type === 'tool_result' ? `${p.status} ${p.content.map((c) => (c.type === 'text' ? c.text : '')).join('').slice(0, 60)}` : p.type)).join('|')}`);
async function restart(script: ScriptStep[], sessionId: string) {
  current = boot(script);
  await current.hub.recover();
  await current.hub.idle(sessionId);
}

beforeEach(async () => {
  db = openDb({ dsn: testDsn() });
  await migrate(db);
  ran = [];
  events = [];
});
afterEach(async () => {
  await current.hub.stop();
  await db.destroy();
});

describe('a normal stop while a turn runs', () => {
  it('answers the cut-off message and the one waiting behind it at the next start, each once', async () => {
    current = boot([{ toolCalls: [{ name: 'slow', args: {} }] }]);
    const { sessionId } = await current.say('one');
    await gate.reached;
    await current.say('two', sessionId);
    await current.hub.stop();
    expect(events.find((e) => e.type === 'turn.cancelled')?.payload).toEqual({ reason: 'interrupted' });
    expect(await current.store.pendingCommands(sessionId)).toHaveLength(2);

    await restart([{ text: 'answer one' }, { text: 'answer two' }], sessionId);
    const told = await story(sessionId);
    expect(told.filter((m) => m.startsWith('user:'))).toEqual(['user: one', 'user: two']);
    expect(told.filter((m) => m.startsWith('assistant: answer'))).toEqual(['assistant: answer one', 'assistant: answer two']);
    expect(told.filter((m) => m.startsWith('system_event/recovery'))).toHaveLength(1);
    expect(await current.store.pendingCommands(sessionId)).toEqual([]);

    // Nothing is left over for a third start.
    await current.hub.stop();
    await restart([], sessionId);
    expect(await story(sessionId)).toEqual(told);
  });

  it('a turn a person cancels stays cancelled', async () => {
    current = boot([{ toolCalls: [{ name: 'slow', args: {} }] }]);
    const { sessionId } = await current.say('one');
    await gate.reached;
    current.hub.cancel(sessionId);
    await current.hub.idle(sessionId);
    await current.hub.stop();
    await restart([], sessionId);
    expect(current.llm.requests).toEqual([]);
  });

  it('a turn that had ended just before the command was ticked off is not answered twice', async () => {
    current = boot([{ text: 'answer one' }]);
    // The process dies between the answer and the tick.
    current.store.markProcessed = () => new Promise(() => undefined);
    const { sessionId } = await current.say('one');
    await expect.poll(() => events.some((e) => e.type === 'turn.completed')).toBe(true);
    await expect.poll(() => story(sessionId)).toEqual(['user: one', 'assistant: answer one']);
    await restart([{ text: 'a second answer' }], sessionId);
    expect(await story(sessionId)).toEqual(['user: one', 'assistant: answer one']);
    expect(await current.store.pendingCommands(sessionId)).toEqual([]);
  });
});

describe('an approved tool', () => {
  const askToPay = async () => {
    current = boot([{ toolCalls: [{ name: 'pay', args: {} }] }, { text: 'paid' }]);
    const { sessionId } = await current.say('pay the bill');
    await current.hub.idle(sessionId);
    const [call] = await current.pending.waiting({ sessionId, kind: 'approval' });
    await current.approvals.resolve(call?.ref as string, 'approve_once', operator());
    await gate.reached;
    return sessionId;
  };

  it('cut by a normal stop is not run again; the model is told and answers', async () => {
    const sessionId = await askToPay();
    await current.hub.stop();
    await restart([{ text: 'please check whether it went through' }], sessionId);
    expect(ran).toEqual(['pay']);
    expect((await story(sessionId)).at(-1)).toBe('assistant: please check whether it went through');
    expect(await current.store.pendingToolCalls(sessionId)).toEqual([]);
  });

  it('cut by a crash is not run again: its result is reported as unknown', async () => {
    const sessionId = await askToPay();
    // The first process is gone without a word; a new one starts on the same data.
    const dead = current;
    await restart([{ text: 'please check whether it went through' }], sessionId);
    expect(ran).toEqual(['pay']);
    const told = await story(sessionId);
    expect(told.some((m) => m.startsWith("tool: error The service restarted while 'pay' was running"))).toBe(true);
    expect(told.at(-1)).toBe('assistant: please check whether it went through');
    dead.hub.cancel(sessionId);
    await dead.hub.stop();
  });

  it('that finished, but whose answer was cut off, still gets its answer', async () => {
    const sessionId = await askToPay();
    // Stops in the model call after the tool.
    current.llm.stream = () => { throw new Error('the process is stopping'); };
    const stopping = current.hub.stop();
    gate.open();
    await stopping;
    await restart([{ text: 'all done' }], sessionId);
    expect(ran).toEqual(['pay']);
    expect((await story(sessionId)).at(-1)).toBe('assistant: all done');
  });
});
