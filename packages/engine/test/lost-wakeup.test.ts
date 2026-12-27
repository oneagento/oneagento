/** A command that arrives while the actor is winding down is still handled (found by the P8-05 chaos run). */
import { afterEach, describe, expect, it } from 'vitest';
import { silentLogger } from '@oneagento/kernel';
import { ConversationStore, PendingCalls, migrate, openDb } from '@oneagento/store';
import type { Db } from '@oneagento/store';
import { FakeClock, FakeLlm, operator, testDsn } from '@oneagento/testkit';
import { AgentCatalog, ApprovalService, EventBus, EventSink, Ingress, SessionHub, ToolPipeline, ToolRegistry } from '../src/index.ts';

let db: Db;
let hub: SessionHub;
afterEach(async () => {
  await hub.stop();
  await db.destroy();
});

describe('the session inbox', () => {
  it('loses no message that is stored just after the actor found its inbox empty', async () => {
    db = openDb({ dsn: testDsn() });
    await migrate(db);
    const clock = new FakeClock(1_000_000);
    const store = new ConversationStore(db, () => clock.now());
    const pending = new PendingCalls(db, () => clock.now());
    const registry = new ToolRegistry();
    const agents = new AgentCatalog({ get: <T,>(path: string) => ({ 'agents.default': 'assistant', 'agents.catalog': [] } as Record<string, unknown>)[path] as T });
    const approvals = new ApprovalService({ pending, store, clock, ttlMs: 60_000, submit: () => Promise.resolve() });
    const llm = new FakeLlm([{ text: 'first' }, { text: 'second' }, { text: 'third' }]);
    hub = new SessionHub({ store, pending, events: new EventSink(store, new EventBus(), clock), llm, registry, pipeline: new ToolPipeline({ registry, approvals, clock }), approvals, agents, clock, logger: silentLogger });
    const ingress = new Ingress({ hub, store, agents, clock });
    const say = (text: string, sessionId?: string) => ingress.receive({ surface: 'web', principal: operator(), content: [{ type: 'text', text }], ...(sessionId ? { target: { sessionId } } : {}) });

    // The moment that matters: the actor has read an empty inbox, and the next message is stored before it stops.
    const read = store.pendingCommands.bind(store);
    const late = ['two', 'three'];
    store.pendingCommands = async (sessionId, limit) => {
      const found = await read(sessionId, limit);
      const text = found.length ? undefined : late.shift();
      if (text) await say(text, sessionId);
      return found;
    };
    const { sessionId } = await say('one');
    await hub.idle(sessionId);
    expect((await store.loadMessages(sessionId)).flatMap((m) => m.parts.map((p) => (p.type === 'text' ? p.text : '')))).toEqual(['one', 'first', 'two', 'second', 'three', 'third']);
    expect(await read(sessionId, 10)).toEqual([]);
  });
});
