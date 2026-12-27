/** AgentSpec `memory.mode` narrows what the caller's role allows and never widens it (spec 13 D5, #74). */
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { MemoryMode } from '@oneagento/contracts';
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

async function seen(agent: MemoryMode | undefined, role: MemoryMode): Promise<{ recall: MemoryMode; tool: MemoryMode }> {
  db = openDb({ dsn: testDsn() });
  await migrate(db);
  const clock = new FakeClock(1_000_000);
  const store = new ConversationStore(db, () => clock.now());
  const pending = new PendingCalls(db, () => clock.now());
  const out: { recall?: MemoryMode; tool?: MemoryMode } = {};
  const registry = new ToolRegistry();
  registry.add(defineTool({
    name: 'peek', description: 'x', input: z.object({}), meta: { group: 'util', modes: ['r'], criticality: 'low', permission: 'auto' },
    execute: (_a, ctx) => { out.tool = ctx.principal.memoryMode; return 'ok'; },
  }));
  const config: Record<string, unknown> = { 'agents.default': 'assistant', 'agents.catalog': [{ id: 'assistant', ...(agent ? { memory: { mode: agent } } : {}) }] };
  const agents = new AgentCatalog({ get: <T,>(path: string) => config[path] as T });
  const approvals = new ApprovalService({ pending, store, clock, ttlMs: 60_000, submit: () => Promise.resolve() });
  hub = new SessionHub({
    store, pending, events: new EventSink(store, new EventBus(), clock), llm: new FakeLlm([{ toolCalls: [{ name: 'peek', args: {} }] }, { text: 'done' }]), registry,
    pipeline: new ToolPipeline({ registry, approvals, clock }), approvals, agents, clock, logger: silentLogger,
    recall: ({ principal }) => { out.recall = principal.memoryMode; return Promise.resolve(undefined); },
  });
  const r = await new Ingress({ hub, store, agents, clock }).receive({ surface: 'web', principal: operator({ memoryMode: role }), content: [{ type: 'text', text: 'hi' }] });
  await hub.idle(r.sessionId);
  return out as { recall: MemoryMode; tool: MemoryMode };
}

describe('agent memory.mode (#74)', () => {
  it.each([
    ['none', 'private', 'none'],
    ['read_only', 'private', 'read_only'],
    ['private', 'read_only', 'read_only'],
    ['private', 'none', 'none'],
    [undefined, 'private', 'private'],
  ] as const)('agent %s with a %s role gets %s, for recall and for tools', async (agent, role, want) => {
    expect(await seen(agent, role)).toEqual({ recall: want, tool: want });
  });
});
