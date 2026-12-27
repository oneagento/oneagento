/** Providers that reuse tool-call ids within a conversation (found by the P8-05 chaos run). */
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { silentLogger } from '@oneagento/kernel';
import { ConversationStore, PendingCalls, migrate, openDb } from '@oneagento/store';
import type { Db } from '@oneagento/store';
import { FakeClock, FakeLlm, operator, testDsn } from '@oneagento/testkit';
import { AgentCatalog, ApprovalService, EventBus, EventSink, Ingress, SessionHub, ToolPipeline, ToolRegistry, defineTool } from '../src/index.ts';

let db: Db;
let hub: SessionHub;
afterEach(async () => {
  await hub.stop();
  await db.destroy();
});

describe('a tool-call id the conversation has used before', () => {
  it('still gets its own approval request, runs once each, and call and result keep matching', async () => {
    db = openDb({ dsn: testDsn() });
    await migrate(db);
    const clock = new FakeClock(1_000_000);
    const store = new ConversationStore(db, () => clock.now());
    const pending = new PendingCalls(db, () => clock.now());
    const ran: string[] = [];
    const registry = new ToolRegistry();
    registry.add(defineTool({
      name: 'wipe', description: 'x', input: z.object({ id: z.string() }), meta: { group: 'util', modes: ['x'], criticality: 'high', permission: 'approval_required' },
      execute: ({ id }) => { ran.push(id); return `wiped ${id}`; },
    }));
    const approvals = new ApprovalService({ pending, store, clock, ttlMs: 60_000, submit: async (s, c) => void (await hub.submit(s, c)) });
    const agents = new AgentCatalog({ get: <T,>(path: string) => ({ 'agents.default': 'assistant', 'agents.catalog': [] } as Record<string, unknown>)[path] as T });
    const wipe = (id: string) => ({ name: 'wipe', args: { id }, callId: 'call_0' });
    // The same id in two answers, and twice within one.
    const llm = new FakeLlm([{ toolCalls: [wipe('A')] }, { text: 'one' }, { toolCalls: [wipe('B'), wipe('C')] }, { text: 'two' }]);
    hub = new SessionHub({ store, pending, events: new EventSink(store, new EventBus(), clock), llm, registry, pipeline: new ToolPipeline({ registry, approvals, clock }), approvals, agents, clock, logger: silentLogger });
    const ingress = new Ingress({ hub, store, agents, clock });
    let sessionId: string | undefined;
    for (const [text, want] of [['x', ['A']], ['y', ['B', 'C']]] as const) {
      const r = await ingress.receive({ surface: 'web', principal: operator(), content: [{ type: 'text', text }], ...(sessionId ? { target: { sessionId } } : {}) });
      sessionId = r.sessionId;
      await hub.idle(sessionId);
      const waiting = await pending.waiting({ sessionId, kind: 'approval' });
      expect(waiting.map((w) => (w.args as { id: string }).id).sort()).toEqual([...want]);
      for (const w of waiting) await approvals.resolve(w.ref, 'approve_once', operator());
      await hub.idle(sessionId);
    }
    expect([...ran].sort()).toEqual(['A', 'B', 'C']);
    const parts = (await store.loadMessages(sessionId as string)).flatMap((m) => m.parts);
    const calls = parts.flatMap((p) => (p.type === 'tool_call' ? [[p.callId, (p.args as { id: string }).id] as const] : []));
    expect(new Set(calls.map(([c]) => c)).size).toBe(3);
    expect(calls[0]?.[0]).toBe('call_0');
    for (const [callId, id] of calls) expect(parts).toContainEqual(expect.objectContaining({ type: 'tool_result', callId, status: 'ok', content: [{ type: 'text', text: `wiped ${id}` }] }));
    expect(parts.at(-1)).toMatchObject({ type: 'text', text: 'two' });
  });
});
