import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { EngineEvent } from '@oneagento/contracts';
import { silentLogger } from '@oneagento/kernel';
import { ConversationStore, PendingCalls, migrate, openDb } from '@oneagento/store';
import type { Db, NewMessage } from '@oneagento/store';
import { FakeClock, FakeLlm, operator, testDsn } from '@oneagento/testkit';
import { AgentCatalog, ApprovalService, EventBus, EventSink, Ingress, SessionHub, ToolPipeline, ToolRegistry, defineTool } from '../src/index.ts';

/**
 * What a client that reconnects gets back (spec 08 D-1, D-7, D-8; spec 09 D6, D8): every event
 * that changes what the person sees is stored with a sequence number and comes back from
 * `eventsSince` exactly as it was published.
 */
let db: Db;
let clock: FakeClock;
let store: ConversationStore;
let pending: PendingCalls;
let bus: EventBus;
let live: EngineEvent[];
let llm: FakeLlm;
let hub: SessionHub;
let ingress: Ingress;
let approvals: ApprovalService;

const FILE = { type: 'media', mediaId: 'med_report', mime: 'application/pdf', kind: 'file', filename: 'report.pdf', size: 1234 } as const;

beforeEach(async () => {
  db = openDb({ dsn: testDsn() });
  await migrate(db);
  clock = new FakeClock(1_000_000);
  store = new ConversationStore(db, () => clock.now());
  pending = new PendingCalls(db, () => clock.now());
  bus = new EventBus();
  live = [];
  bus.subscribeAll((e) => live.push(e));
  llm = new FakeLlm();
  const registry = new ToolRegistry();
  registry.add(defineTool({
    name: 'run_command', description: 'Run a shell command.', input: z.object({ command: z.string() }),
    meta: { group: 'shell', modes: ['x'], criticality: 'high', permission: 'approval_required' },
    execute: ({ command }) => `ran ${command}`,
  }));
  registry.add(defineTool({
    name: 'send_file', description: 'Send a file.', input: z.object({}),
    meta: { group: 'files', modes: ['r'], criticality: 'low', permission: 'auto' },
    execute: () => ({ content: [{ type: 'text', text: 'Sent report.pdf.' }, FILE] }),
  }));
  const agents = new AgentCatalog({ get: <T,>(path: string) => ({ 'agents.default': 'assistant', 'agents.catalog': [] })[path] as T });
  const holder: { hub?: SessionHub } = {};
  approvals = new ApprovalService({ pending, store, clock, ttlMs: 60_000, submit: async (sessionId, command) => void (await holder.hub?.submit(sessionId, command)) });
  const pipeline = new ToolPipeline({ registry, approvals, clock });
  hub = new SessionHub({ store, pending, events: new EventSink(store, bus, clock), llm, registry, pipeline, approvals, agents, clock, logger: silentLogger });
  holder.hub = hub;
  ingress = new Ingress({ hub, store, agents, clock });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await hub.stop();
  await db.destroy();
});

const say = (text: string, sessionId?: string) => ingress.receive({ surface: 'web', principal: operator(), content: [{ type: 'text', text }], ...(sessionId ? { target: { sessionId } } : {}) });
const replay = async (sessionId: string) => (await store.eventsSince(sessionId, 0)).events;

describe('replay after reconnect', () => {
  it('a model or tools change on an empty conversation, before its first message, is stored with a seq and replayed (spec 08 D-1)', async () => {
    const session = await ingress.open(operator(), { surface: 'web' });
    expect(await store.loadMessages(session.id)).toEqual([]);
    await hub.submit(session.id, { t: 'set_model', modelId: 'openrouter:some/model' });
    await hub.submit(session.id, { t: 'set_tools', selector: { names: ['send_file'] } });
    await hub.idle(session.id);

    const stored = await replay(session.id);
    const model = stored.find((e) => e.type === 'session.model_changed');
    const tools = stored.find((e) => e.type === 'session.tools_changed');
    expect(model).toMatchObject({ payload: { modelId: 'openrouter:some/model' } });
    expect(model?.seq).toBeGreaterThan(0);
    expect(tools?.type === 'session.tools_changed' && tools.payload.removed).toEqual(['run_command']);
    expect(tools?.seq).toBeGreaterThan(model?.seq ?? Infinity);
    // What was published live is what comes back.
    expect(live.filter((e) => e.type.startsWith('session.') && e.seq > 0)).toEqual(stored.filter((e) => e.type.startsWith('session.')));
    expect((await store.getSession(session.id))?.modelOverride).toBe('openrouter:some/model');
  });

  it('approval.requested gets a seq and comes back from eventsSince, also from a later cursor (spec 08 D-7)', async () => {
    llm.push({ text: 'Deploying.', toolCalls: [{ name: 'run_command', args: { command: 'make deploy' }, callId: 'c1' }] });
    const r = await say('deploy please');
    await hub.idle(r.sessionId);
    const requested = live.find((e) => e.type === 'approval.requested');
    expect(requested?.seq).toBeGreaterThan(0);

    const stored = await replay(r.sessionId);
    expect(stored.find((e) => e.type === 'approval.requested')).toEqual(requested);
    // The user's own message is replayable too (message.saved, stored in the same transaction).
    const own = stored.find((e) => e.type === 'message.saved' && e.payload.message.role === 'user');
    expect(own?.type === 'message.saved' && own.payload.message.id).toBe(r.messageId);
    // A client that saw everything up to just before the request gets it from its cursor.
    const after = (await store.eventsSince(r.sessionId, (requested?.seq ?? 1) - 1)).events;
    expect(after[0]).toEqual(requested);
  });

  it('a tool result with a file keeps its media part in the replayed tool.result and message.saved (spec 08 D-8, spec 09 D6)', async () => {
    llm.push({ toolCalls: [{ name: 'send_file', args: {}, callId: 'c1' }] }, { text: 'Here it is.' });
    const r = await say('send me the report');
    await hub.idle(r.sessionId);

    const stored = await replay(r.sessionId);
    const result = stored.find((e) => e.type === 'tool.result');
    expect(result?.type === 'tool.result' && result.payload.content).toEqual([{ type: 'text', text: 'Sent report.pdf.' }, FILE]);
    const saved = stored.find((e) => e.type === 'message.saved' && e.payload.message.role === 'tool');
    const part = saved?.type === 'message.saved' ? saved.payload.message.parts[0] : undefined;
    expect(part?.type === 'tool_result' && part.content).toContainEqual(FILE);
    // And the stored message itself, which history and v1 `?since=` read.
    const tool = (await store.loadMessages(r.sessionId)).find((m) => m.role === 'tool')?.parts[0];
    expect(tool?.type === 'tool_result' && tool.content).toContainEqual(FILE);
  });
});

describe('a store failure mid-turn (spec 09 D8)', () => {
  it('a message that cannot be saved ends the turn turn.failed, with the turn recorded as error', async () => {
    const real = ConversationStore.prototype.appendMessage;
    // Fails for the assistant's answer only: the user message before it and the error note after it are saved.
    vi.spyOn(ConversationStore.prototype, 'appendMessage').mockImplementation(function (this: ConversationStore, input: NewMessage) {
      if (input.role === 'assistant') return Promise.reject(new Error('SQLITE_FULL: database or disk is full'));
      return real.call(this, input);
    });
    llm.push({ text: 'An answer that is never stored.' });
    const r = await say('hi');
    await hub.idle(r.sessionId);

    const failed = live.find((e) => e.type === 'turn.failed');
    expect(failed?.type === 'turn.failed' && failed.payload).toMatchObject({ kind: 'internal', message: expect.stringContaining('SQLITE_FULL') });
    expect(live.map((e) => e.type)).not.toContain('turn.completed');
    const turnId = live.find((e) => e.type === 'turn.started')?.turnId ?? '';
    expect(await store.getTurn(turnId)).toMatchObject({ status: 'error', error: expect.stringContaining('SQLITE_FULL') });
    expect((await store.loadMessages(r.sessionId)).map((m) => m.role)).toEqual(['user', 'system_event']);
    expect((await store.getSession(r.sessionId))?.state).toBe('idle');
  });

  it('an event that cannot be stored ends the turn turn.failed, with the turn recorded as error', async () => {
    const real = ConversationStore.prototype.appendEvent;
    vi.spyOn(ConversationStore.prototype, 'appendEvent').mockImplementation(function (this: ConversationStore, input: Parameters<typeof real>[0]) {
      if (input.type === 'tool.result') return Promise.reject(new Error('SQLITE_IOERR: disk I/O error'));
      return real.call(this, input);
    } as typeof real);
    llm.push({ toolCalls: [{ name: 'send_file', args: {}, callId: 'c1' }] }, { text: 'never reached' });
    const r = await say('send me the report');
    await hub.idle(r.sessionId);

    const failed = live.find((e) => e.type === 'turn.failed');
    expect(failed?.type === 'turn.failed' && failed.payload.message).toContain('SQLITE_IOERR');
    expect(failed?.seq).toBeGreaterThan(0);
    expect(llm.requests).toHaveLength(1);
    const turnId = live.find((e) => e.type === 'turn.started')?.turnId ?? '';
    expect((await store.getTurn(turnId))?.status).toBe('error');
    expect((await store.getSession(r.sessionId))?.state).toBe('idle');
  });
});
