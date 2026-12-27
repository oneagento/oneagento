import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { ChatRequest, EngineEvent, Message } from '@oneagento/contracts';
import { silentLogger } from '@oneagento/kernel';
import { ConversationStore, PendingCalls, migrate, openDb } from '@oneagento/store';
import type { Db } from '@oneagento/store';
import { FakeClock, FakeLlm, operator, testDsn } from '@oneagento/testkit';
import type { ScriptStep } from '@oneagento/testkit';
import { AgentCatalog, ApprovalService, ContextManager, EventBus, EventSink, Ingress, SessionHub, ToolPipeline, ToolRegistry, compactionSettings, defineTool } from '../src/index.ts';

/**
 * G4 gate: a long conversation stays inside the model's window without breaking tool
 * pairing (plan Phase 4 exit gate). 120 turns, every other one calling tools that return
 * large results, against a 6,000-token window.
 */
const WINDOW = 6000;
const TURNS = 120;

let db: Db;
let hub: SessionHub;
let ingress: Ingress;
let llm: FakeLlm;
let context: ContextManager;
let events: EngineEvent[];

beforeEach(async () => {
  db = openDb({ dsn: testDsn() });
  await migrate(db);
  const clock = new FakeClock(1_000_000);
  const store = new ConversationStore(db, () => clock.now());
  const bus = new EventBus();
  events = [];
  bus.subscribeAll((e) => events.push(e));
  const sink = new EventSink(store, bus, clock);
  const registry = new ToolRegistry();
  registry.add(defineTool({
    name: 'read_log', description: 'Reads a log.', input: z.object({ n: z.number() }), meta: { group: 'util', modes: ['r'], criticality: 'low', permission: 'auto' },
    execute: ({ n }) => `log ${n}: ${'line of output '.repeat(250)}`, // ~3,700 characters
  }));
  const pending = new PendingCalls(db, () => clock.now());
  const agents = new AgentCatalog({ get: <T,>(path: string) => ({ 'agents.default': 'assistant', 'agents.catalog': [] })[path] as T });
  const holder: { hub?: SessionHub } = {};
  const approvals = new ApprovalService({ pending, store, clock, ttlMs: 60_000, submit: async (s, c) => void (await holder.hub?.submit(s, c)) });
  // The fake provider counts like the estimate, so calibration stays at 1 and the numbers are exact.
  llm = new FakeLlm([], { usage: (r, text) => ({ inputTokens: context.estimate(r.messages, r.tools ?? []), outputTokens: Math.ceil(text.length / 4) }) });
  context = new ContextManager({
    store, events: sink, llm, clock, logger: silentLogger, budgetOf: () => WINDOW,
    settings: (session, spec) => compactionSettings({ enabled: true, trigger_percent: 75, tail_percent: 20, clear_tool_results_over_chars: 2000, instructions: '', failure_backoff: true, summary_max_words: 150, hooks: [], by_kind: {} }, session, spec),
  });
  hub = new SessionHub({ store, pending, events: sink, llm, registry, pipeline: new ToolPipeline({ registry, approvals, clock }), approvals, agents, clock, logger: silentLogger, context });
  holder.hub = hub;
  ingress = new Ingress({ hub, store, agents, clock });
});
afterEach(async () => {
  await hub.stop();
  await db.destroy();
});

/** Every tool call in a request has its result right after, and every result its call. */
function pairingProblems(messages: readonly Message[]): string[] {
  const problems: string[] = [];
  const open = new Set<string>();
  for (const m of messages) {
    for (const p of m.parts) {
      if (p.type === 'tool_call') open.add(p.callId);
      if (p.type === 'tool_result') {
        if (!open.has(p.callId)) problems.push(`result ${p.callId} without its call`);
        open.delete(p.callId);
      }
    }
    if (m.role === 'user' && open.size) problems.push(`calls ${[...open].join(', ')} without results before a user message`);
  }
  return problems;
}

describe('G4 soak: a long conversation stays within the window', () => {
  it(`runs ${TURNS} turns with large tool results, compacting as it goes, never over the window and never breaking tool pairing`, async () => {
    const summarizer = (r: ChatRequest) => r.telemetry?.purpose === 'summarizer';
    let turn = 0;
    const step: ScriptStep = (r) => {
      if (summarizer(r)) return { text: `## Goal\nThe user is reviewing logs; ${turn} turns so far.\n## Progress\nLogs read and discussed.` };
      const last = r.messages.at(-1);
      // Every other turn: one tool call first, then the answer once its result is in.
      if (turn % 2 === 0 && last?.role === 'user') return { toolCalls: [{ name: 'read_log', args: { n: turn } }] };
      return { text: `Answer for turn ${turn}: ${'detail '.repeat(40)}` };
    };
    // Plenty of steps; each call takes one.
    for (let i = 0; i < TURNS * 4; i++) llm.push(step);

    let sid: string | undefined;
    for (turn = 0; turn < TURNS; turn++) {
      const r = await ingress.receive({ surface: 'web', principal: operator(), content: [{ type: 'text', text: `Question ${turn}: ${'context '.repeat(60)}` }], ...(sid ? { target: { sessionId: sid } } : {}) });
      sid = r.sessionId;
      await hub.idle(sid);
    }

    const agentCalls = llm.requests.filter((r) => !summarizer(r));
    expect(agentCalls.length).toBeGreaterThanOrEqual(TURNS * 1.5);
    const sizes = agentCalls.map((r) => context.estimate(r.messages, r.tools ?? []));
    expect(Math.max(...sizes), 'largest request (estimated tokens)').toBeLessThanOrEqual(WINDOW);
    for (const [i, r] of agentCalls.entries()) expect(pairingProblems(r.messages), `request ${i}`).toEqual([]);

    expect(events.filter((e) => e.type === 'turn.failed')).toEqual([]);
    expect(events.filter((e) => e.type === 'turn.completed').length).toBe(TURNS);
    const compactions = events.filter((e) => e.type === 'compaction.completed');
    expect(compactions.length).toBeGreaterThan(5);
    // The model still sees the latest question in full, and a summary of what came before.
    const lastCall = agentCalls.at(-1) as ChatRequest;
    expect(JSON.stringify(lastCall.messages)).toContain(`Question ${TURNS - 1}:`);
    expect(lastCall.messages[1]).toMatchObject({ role: 'system_event', meta: { eventKind: 'summary' } });
  }, 60_000);
});
