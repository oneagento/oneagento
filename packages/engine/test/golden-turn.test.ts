import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { EngineEvent, Message } from '@oneagento/contracts';
import { childTraceparent, silentLogger } from '@oneagento/kernel';
import type { SpanAttributes, Tracer } from '@oneagento/kernel';
import { toProviderPrompt } from '@oneagento/llm';
import { ConversationStore, PendingCalls, migrate, openDb } from '@oneagento/store';
import type { Db } from '@oneagento/store';
import { FakeClock, FakeLlm, operator, testDsn } from '@oneagento/testkit';
import { AgentCatalog, ApprovalService, EventBus, EventSink, Ingress, SessionHub, ToolPipeline, ToolRegistry, defineTool } from '../src/index.ts';

// Golden turns (spec 16 §3.04, test_golden_turn.py; spec 17 ISS-AC-01): whole turns through the
// session hub, the real store and the real tool pipeline, with a scripted model. Node's event names
// differ from Python's (tool_call → tool.call, token → text.delta, done → turn.completed).

let db: Db;
let clock: FakeClock;
let store: ConversationStore;
let pending: PendingCalls;
let events: EngineEvent[];
let llm: FakeLlm;
let hub: SessionHub;
let ingress: Ingress;
let approvals: ApprovalService;
let ran: string[];
/** Spans the engine reported, in the order they ended. */
let spans: { name: string; traceparent: string; parent?: string; attributes: SpanAttributes; error: boolean }[];
let toolTrace: string | undefined;
let config: Record<string, unknown>;
const recorder: Tracer = {
  startSpan(name, opts) {
    const span = { name, traceparent: childTraceparent(opts?.parent), ...(opts?.parent ? { parent: opts.parent } : {}), attributes: { ...opts?.attributes }, error: false };
    return { traceparent: span.traceparent, set: (a) => Object.assign(span.attributes, a), end: (err) => void spans.push({ ...span, error: err !== undefined }) };
  },
};

beforeEach(async () => {
  db = openDb({ dsn: testDsn() });
  await migrate(db);
  // 2026-12-24 09:30 UTC: a time the system prompt must not show.
  clock = new FakeClock(Date.UTC(2026, 11, 24, 9, 30));
  store = new ConversationStore(db, () => clock.now());
  pending = new PendingCalls(db, () => clock.now());
  events = [];
  ran = [];
  spans = [];
  toolTrace = undefined;
  llm = new FakeLlm();
  const bus = new EventBus();
  bus.subscribeAll((e) => events.push(e));
  const sink = new EventSink(store, bus, clock);
  const registry = new ToolRegistry();
  registry.add(defineTool({
    name: 'lookup_weather', description: 'Weather for a city.', input: z.object({ city: z.string() }),
    meta: { group: 'util', modes: ['r'], criticality: 'low', permission: 'auto' },
    execute: ({ city }, ctx) => {
      toolTrace = ctx.traceparent;
      if (city === 'Atlantis') throw new Error('no such city');
      return `Sunny in ${city}.`;
    },
  }));
  registry.add(defineTool({
    name: 'deploy', description: 'Deploy.', input: z.object({ target: z.string() }),
    meta: { group: 'ops', modes: ['x'], criticality: 'high', permission: 'approval_required' },
    execute: ({ target }) => {
      ran.push(target);
      return `deployed ${target}`;
    },
  }));
  config = { 'agents.default': 'assistant' };
  const agents = new AgentCatalog({ get: <T,>(path: string) => config[path] as T });
  const holder: { hub?: SessionHub } = {};
  approvals = new ApprovalService({ pending, store, clock, ttlMs: 60_000, submit: async (sessionId, command) => void (await holder.hub?.submit(sessionId, command)) });
  const pipeline = new ToolPipeline({ registry, approvals, clock, tracer: recorder });
  hub = new SessionHub({ store, pending, events: sink, llm, registry, pipeline, approvals, agents, clock, logger: silentLogger, tracer: recorder });
  holder.hub = hub;
  ingress = new Ingress({ hub, store, agents, clock });
});
afterEach(async () => {
  await hub.stop();
  await db.destroy();
});

const say = async (text: string, extra: Record<string, unknown> = {}) => {
  const r = await ingress.receive({ surface: 'web', principal: operator(), content: [{ type: 'text', text }], ...extra });
  await hub.idle(r.sessionId);
  return r;
};
const roles = async (sessionId: string) => (await store.loadMessages(sessionId)).map((m) => m.role);
/** The events people watch for, in order (Node's names). */
const flow = (sessionId: string, from = 0) =>
  events.slice(from).filter((e) => e.sessionId === sessionId && ['tool.call', 'tool.result', 'text.delta', 'turn.completed', 'approval.requested', 'approval.resolved', 'tool.resumed'].includes(e.type)).map((e) => e.type)
    .filter((t, i, all) => t !== 'text.delta' || all[i - 1] !== 'text.delta'); // a run of deltas counts once
/** What the model is shown of a message: role, content and the per-turn context it travels with. */
const shown = (m: Message) => JSON.stringify([m.role, m.parts, m.meta.turnContext ?? null]);

describe('golden turns (ISS-AC-01)', () => {
  it('a pasted key reaches neither the title, the store, the events nor the model, and the model is told', async () => {
    const key = `123456789:${'aB3dE5f'.repeat(5)}`;
    llm.push({ text: 'I did not get the token.' });
    const r = await say(`${key} is my bot token`);
    const messages = await store.loadMessages(r.sessionId);
    expect(messages[0]?.parts).toEqual([{ type: 'text', text: '[removed by OneAgento: Telegram bot token] is my bot token' }]);
    expect(messages[0]?.meta.turnContext).toContain('note: a key or token was removed');
    const everything = JSON.stringify([await store.getSession(r.sessionId), messages, events, llm.requests]);
    expect(everything).toContain('removed by OneAgento');
    expect(everything).not.toContain(key);
  });

  it('keys are kept when the setting is off', async () => {
    const key = `123456789:${'aB3dE5f'.repeat(5)}`;
    llm.push({ text: 'ok' });
    ingress = new Ingress({ hub, store, agents: new AgentCatalog({ get: <T,>(path: string) => config[path] as T }), clock, maskKeys: () => false });
    const r = await say(key);
    expect((await store.loadMessages(r.sessionId))[0]?.parts).toEqual([{ type: 'text', text: key }]);
  });

  // TST-0068
  it('a turn with a tool call: tool.call, tool.result, the streamed answer, turn.completed; rows and payloads', async () => {
    llm.push({ toolCalls: [{ name: 'lookup_weather', args: { city: 'Colombo' }, callId: 'c1' }] }, { text: 'It is sunny in Colombo.' });
    const { sessionId } = await say('Weather in Colombo?');
    expect(flow(sessionId)).toEqual(['tool.call', 'tool.result', 'text.delta', 'turn.completed']);
    const of = <T extends EngineEvent['type']>(type: T) => events.find((e) => e.type === type) as Extract<EngineEvent, { type: T }>;
    expect(of('tool.call').payload).toMatchObject({ name: 'lookup_weather', args: { city: 'Colombo' } });
    expect(of('tool.result').payload).toMatchObject({ name: 'lookup_weather', status: 'ok' });
    expect(JSON.stringify(of('tool.result').payload.content)).toContain('Sunny in Colombo');
    expect(of('turn.completed').payload.text).toBe('It is sunny in Colombo.');
    expect(await roles(sessionId)).toEqual(['user', 'assistant', 'tool', 'assistant']);
  });

  // TST-0069
  it('three parallel calls (the third fails): results in the order asked, status from the result itself, and a reload needs no repair', async () => {
    llm.push({ toolCalls: [
      { name: 'lookup_weather', args: { city: 'Colombo' }, callId: 'c1' },
      { name: 'lookup_weather', args: { city: 'Kandy' }, callId: 'c2' },
      { name: 'lookup_weather', args: { city: 'Atlantis' }, callId: 'c3' },
    ] }, { text: 'Two of three.' });
    const { sessionId } = await say('Three cities?');
    const results = events.filter((e): e is Extract<EngineEvent, { type: 'tool.result' }> => e.type === 'tool.result');
    expect(results.map((e) => e.payload.callId)).toEqual(['c1', 'c2', 'c3']);
    expect(results.map((e) => e.payload.status)).toEqual(['ok', 'ok', 'error']);
    expect(flow(sessionId)).toEqual(['tool.call', 'tool.call', 'tool.call', 'tool.result', 'tool.result', 'tool.result', 'text.delta', 'turn.completed']);
    const stored = await store.loadMessages(sessionId);
    const toolParts = stored.flatMap((m) => m.parts.flatMap((p) => (p.type === 'tool_result' ? [[p.callId, p.status]] : [])));
    expect(toolParts).toEqual([['c1', 'ok'], ['c2', 'ok'], ['c3', 'error']]);
    // A reload shows the model the same thing again, with every call answered.
    llm.push({ text: 'ok' });
    await say('and now?', { target: { sessionId } });
    const reloaded = llm.requests.at(-1)?.messages ?? [];
    expect(reloaded.filter((m) => m.role !== 'system_prompt').slice(0, stored.length).map(shown)).toEqual(stored.map(shown));
  });

  // TST-0071 TST-0072 TST-0133 TST-0134
  it('the prompt prefix is stable across turns, and the system prompt holds no timestamp', async () => {
    llm.push({ toolCalls: [{ name: 'lookup_weather', args: { city: 'Colombo' }, callId: 'c1' }] }, { text: 'Sunny.' });
    const { sessionId } = await say('Weather?');
    await clock.advance(65_000); // a minute later: the time moves, the prefix must not
    llm.push({ text: 'Still sunny.' });
    await say('And now?', { target: { sessionId } });
    const [, lastOfTurn1, firstOfTurn2] = llm.requests;
    const answer = (await store.loadMessages(sessionId)).filter((m) => m.role === 'assistant')[1] as Message;
    // Turn 2 = turn 1's last request + turn 1's answer + exactly one new user message.
    expect(firstOfTurn2?.messages.map(shown)).toEqual([...(lastOfTurn1?.messages ?? []).map(shown), shown(answer), shown(firstOfTurn2?.messages.at(-1) as Message)]);
    expect(firstOfTurn2?.messages.at(-1)?.role).toBe('user');
    expect(firstOfTurn2?.tools).toEqual(lastOfTurn1?.tools);
    for (const request of llm.requests) {
      expect(request.messages[0]?.role).toBe('system_prompt');
      expect(JSON.stringify(request.messages[0]?.parts)).not.toMatch(/\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/);
    }
  });

  // TST-0077
  it('a step limit changed in the config applies to the next turn, without a restart', async () => {
    config['agents.catalog'] = [{ id: 'assistant', budget: { max_steps: 1 } }];
    llm.push({ toolCalls: [{ name: 'lookup_weather', args: { city: 'Kandy' }, callId: 'c1' }] }, { text: 'I ran out of steps.' });
    const { sessionId } = await say('Weather?');
    expect(JSON.stringify(llm.requests[1]?.messages.at(-1))).toContain('step limit');
    config['agents.catalog'] = [{ id: 'assistant', budget: { max_steps: 10 } }];
    llm.push({ toolCalls: [{ name: 'lookup_weather', args: { city: 'Kandy' }, callId: 'c2' }] }, { text: 'Sunny in Kandy.' });
    await say('Weather?', { target: { sessionId } });
    expect(JSON.stringify(llm.requests[3]?.messages.at(-1))).not.toContain('step limit');
    expect(llm.requests[3]?.tools?.length).toBeGreaterThan(0);
  });

  // TST-0151
  it('a tool switched off for the conversation leaves the list in the next system prompt', async () => {
    config['agents.catalog'] = [{ id: 'assistant', instruction: 'Be brief.' }];
    llm.push({ text: 'one' }, { text: 'two' });
    const { sessionId } = await say('hi');
    await hub.submit(sessionId, { t: 'set_tools', selector: { exclude: ['deploy'] } });
    await say('again', { target: { sessionId } });
    const prompts = llm.requests.map((r) => (r.messages[0]?.parts[0] as { text: string }).text);
    expect(prompts.every((p) => p.startsWith('Be brief.\n\n'))).toBe(true);
    expect(prompts[0]).toContain('Tools you can call (2): deploy, lookup_weather.');
    expect(prompts[1]).toContain('Tools you can call (1): lookup_weather.');
  });

  // TST-0079 TST-0128
  it('the time travels with the newest user message, in its turn context', async () => {
    llm.push({ text: 'Hi.' });
    await say('hello there');
    const newest = llm.requests[0]?.messages.at(-1) as Message;
    expect(newest.meta.turnContext).toMatch(/^<turn_context>\ntime: 2026-12-24 09:30 UTC\n/);
    const wire = toProviderPrompt([newest]);
    const text = (wire[0]?.content as { type: string; text: string }[])[0]?.text ?? '';
    expect(text.startsWith('<turn_context>\ntime: ')).toBe(true);
    expect(text.endsWith('hello there')).toBe(true);
  });

  // TST-0073 TST-0076
  it('a gated call end to end: the turn suspends with an approval pending; approving patches that tool message in place and the turn goes on', async () => {
    llm.push({ text: 'I will deploy.', toolCalls: [{ name: 'deploy', args: { target: 'prod' }, callId: 'c1' }] });
    const { sessionId, messageId } = await say('deploy prod');
    // Node suspends the turn instead of answering "waiting" (architecture 04 §7): the approval is pending, nothing ran.
    // The model's words stream first; the call's result is the pending marker; the request follows it.
    expect(flow(sessionId)).toEqual(['text.delta', 'tool.call', 'tool.result', 'approval.requested', 'turn.completed']);
    const done = events.find((e): e is Extract<EngineEvent, { type: 'turn.completed' }> => e.type === 'turn.completed');
    expect(done?.payload.suspended).toBe(true);
    const [request] = await approvals.list(operator(), sessionId);
    expect(request).toMatchObject({ tool: 'deploy', args: { target: 'prod' }, status: 'waiting' });
    expect(ran).toEqual([]);
    expect(await roles(sessionId)).toEqual(['user', 'assistant', 'tool']);
    const toolBefore = (await store.loadMessages(sessionId))[2] as Message;
    expect(toolBefore.parts[0]).toMatchObject({ type: 'tool_result', callId: 'c1', status: 'pending' });

    const mark = events.length;
    llm.push({ text: 'Deployed.' });
    await approvals.resolve(request?.ref as string, 'approve_once', operator());
    await hub.idle(sessionId);
    expect(flow(sessionId, mark)).toEqual(['approval.resolved', 'tool.resumed', 'text.delta', 'turn.completed']);
    expect(ran).toEqual(['prod']);
    const after = await store.loadMessages(sessionId);
    // The same tool message, now answered; one new message (the reply); no new user message.
    expect(after.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
    expect(after[2]?.id).toBe(toolBefore.id);
    expect(after[2]?.parts[0]).toMatchObject({ callId: 'c1', status: 'ok', content: [{ type: 'text', text: 'deployed prod' }] });
    expect(after.filter((m) => m.role === 'user').map((m) => m.id)).toEqual([messageId]);
  });

  // TST-0075 TST-0139 TST-0140
  it('an engine-run turn is stored as a system event, and reaches the provider as tagged user-role text', async () => {
    const session = await store.createSession({ ownerUserId: 'owner', agent: 'assistant', kind: 'trigger' });
    llm.push({ text: 'Plants watered.' });
    await hub.submit(session.id, { t: 'trigger_fire', jobId: 'sch_1', source: 'schedule', content: [{ type: 'text', text: 'water the plants' }], trust: 'trusted' });
    await hub.idle(session.id);
    expect(await roles(session.id)).toEqual(['system_event', 'assistant']);
    const sent = llm.requests[0]?.messages ?? [];
    expect(sent.map((m) => m.role)).toEqual(['system_prompt', 'system_event']);
    const wire = toProviderPrompt(sent);
    expect(wire.map((m) => m.role)).toEqual(['system', 'user']);
    expect(JSON.stringify(wire[1]?.content)).toContain('<engine-event kind=\\"trigger\\">\\nwater the plants\\n</engine-event>');
  });

  // TST-0081
  it('each turn carries its own origin: every event names the surface that turn came from; the conversation keeps its own', async () => {
    llm.push({ toolCalls: [{ name: 'lookup_weather', args: { city: 'Colombo' }, callId: 'c1' }] }, { text: 'one' }, { text: 'two' });
    const first = await say('from telegram', { surface: 'telegram' });
    const mark = events.length;
    await say('from discord', { surface: 'discord', target: { sessionId: first.sessionId } });
    const turnOf = (from: number, to: number) => events.slice(from, to).filter((e) => e.turnId && e.type !== 'session.state');
    const turn1 = turnOf(0, mark);
    const turn2 = turnOf(mark, events.length);
    expect(turn1.length).toBeGreaterThan(4);
    expect(turn2.length).toBeGreaterThan(2);
    expect(turn1.every((e) => e.origin?.surface === 'telegram')).toBe(true);
    expect(turn2.every((e) => e.origin?.surface === 'discord')).toBe(true);
    // Stored events keep it too (a client catching up reads them from the database).
    const storedEvents = (await store.eventsSince(first.sessionId, 0)).events;
    expect(storedEvents.filter((e) => e.type === 'turn.completed').map((e) => e.origin?.surface)).toEqual(['telegram', 'discord']);
    const rows = (await store.loadMessages(first.sessionId)).filter((m) => m.role === 'user');
    expect(rows.map((m) => /channel: (\w+)/.exec(m.meta.turnContext ?? '')?.[1])).toEqual(['telegram', 'discord']);
    expect((await store.getSession(first.sessionId))?.surface).toBe('telegram');
  });
});

describe('telemetry spans (spec 17 ISS-047)', () => {
  it('a turn is an invoke_agent span; each model call and tool run is a child span with GenAI attributes; the tool gets its trace', async () => {
    llm.push({ toolCalls: [{ name: 'lookup_weather', args: { city: 'Colombo' }, callId: 'c1' }] }, { text: 'Sunny.' });
    const { sessionId } = await say('Weather?');
    expect(spans.map((s) => s.name)).toEqual(['chat position:agent', 'execute_tool lookup_weather', 'chat position:agent', 'invoke_agent assistant']);
    const turn = spans.at(-1);
    expect(turn?.attributes).toMatchObject({ 'gen_ai.operation.name': 'invoke_agent', 'gen_ai.conversation.id': sessionId, 'agento.turn.status': 'ok' });
    const trace = (tp?: string) => tp?.split('-')[1];
    for (const child of spans.slice(0, -1)) {
      expect(trace(child.traceparent)).toBe(trace(turn?.traceparent));
      expect(child.parent).toBe(turn?.traceparent);
    }
    expect(spans[0]?.attributes).toMatchObject({ 'gen_ai.operation.name': 'chat', 'gen_ai.usage.input_tokens': expect.any(Number), 'gen_ai.provider.name': 'fake' });
    const tool = spans[1];
    expect(tool?.attributes).toMatchObject({ 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': 'lookup_weather', 'gen_ai.tool.call.id': 'c1', 'agento.tool.status': 'ok' });
    // What a tool forwards to an MCP server or a remote agent is its own span's context.
    expect(toolTrace).toBe(tool?.traceparent);
  });

  it('a failed tool run ends its span as failed', async () => {
    llm.push({ toolCalls: [{ name: 'lookup_weather', args: { city: 'Atlantis' }, callId: 'c1' }] }, { text: 'No.' });
    await say('Atlantis?');
    expect(spans.find((s) => s.name === 'execute_tool lookup_weather')).toMatchObject({ error: true, attributes: { 'agento.tool.status': 'error' } });
  });
});
