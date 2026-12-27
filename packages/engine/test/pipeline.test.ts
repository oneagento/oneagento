/** The one place tools are called: what its checks do at the edges (gaps found by the mutation tests). */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { AgentSpec, Session } from '@oneagento/contracts';
import type { ToolCallPart, TrustLevel } from '@oneagento/contracts';
import { silentLogger } from '@oneagento/kernel';
import { FakeClock, operator } from '@oneagento/testkit';
import { MemoryApprovalGate, ToolPipeline, ToolRegistry, computeToolView, defineTool } from '../src/index.ts';
import type { ToolContext, ToolDefinition } from '../src/index.ts';

function setup(over: Partial<Omit<ToolDefinition, 'execute'>> & { execute?: (args: unknown, ctx: ToolContext) => unknown }, deps: { maxResultChars?: number; redact?: (t: string) => string } = {}) {
  const registry = new ToolRegistry();
  const seen: ToolContext[] = [];
  const execute = over.execute ?? (() => 'done');
  registry.add(defineTool({
    name: 'act', description: 'x', input: z.object({ n: z.number().optional() }), meta: { group: 'util', modes: ['x'], criticality: 'low', permission: 'auto' }, ...over,
    execute: (args: unknown, ctx: ToolContext) => { seen.push(ctx); return execute(args, ctx); },
  } as never));
  const gate = new MemoryApprovalGate();
  const clock = new FakeClock(0);
  const session = Session.parse({ id: 'ses_1', ownerUserId: 'owner', agent: 'assistant', kind: 'chat', visibility: 'normal', state: 'idle', createdAt: 0, lastActiveAt: 0 });
  const abort = new AbortController();
  const pipeline = new ToolPipeline({ registry, approvals: gate, clock, ...deps });
  const run = (opts: { trust?: TrustLevel; approved?: boolean; args?: unknown; reportProgress?: (id: string, name: string, u: object) => void } = {}) => {
    const trust = opts.trust ?? 'trusted';
    const view = computeToolView(registry, { spec: AgentSpec.parse({ id: 'assistant' }), trust: 'trusted', sessionKind: 'chat', sessionId: 'ses_1' });
    const call: ToolCallPart = { type: 'tool_call', callId: 'c1', name: 'act', args: opts.args ?? {} };
    return pipeline.run(call, view, { session, turnId: 't', principal: operator(), trust, signal: abort.signal, logger: silentLogger, clock, ...(opts.reportProgress ? { reportProgress: opts.reportProgress } : {}) } as never, { approved: opts.approved });
  };
  return { run, seen, gate, clock, abort };
}
const text = (r: { result: { content: { type: string }[] } }) => r.result.content.map((p) => (p as { text?: string }).text ?? '').join('');

describe('approval', () => {
  const gated = { meta: { group: 'util', modes: ['x'], criticality: 'high', permission: 'approval_required' } } as Partial<Omit<ToolDefinition, 'execute'>>;

  it('a check that throws refuses the call instead of letting it run', async () => {
    const t = setup({ approvalPolicy: () => { throw new Error('disk gone'); } });
    expect(text(await t.run())).toBe("'act' could not be checked for approval: disk gone");
    expect(t.seen).toEqual([]);
  });

  it('untrusted input is refused without a prompt, whatever is asked', async () => {
    const t = setup(gated);
    const r = await t.run({ trust: 'untrusted' });
    expect(r.result.status).toBe('error');
    expect(r.approval).toBeUndefined();
    expect(t.gate.requests).toEqual([]);
    expect(t.seen).toEqual([]);
  });

  // TST-0474 TST-0544
  it('the tool learns whether a person agreed: only after a grant, never for a call that needed none', async () => {
    const t = setup(gated);
    expect((await t.run()).result.status).toBe('pending');
    expect(t.seen).toEqual([]);
    await t.run({ approved: true });
    t.gate.grant('ses_1', 'act');
    await t.run();
    expect(t.seen.map((c) => c.approved)).toEqual([true, true]);
    const free = setup({});
    await free.run();
    expect(free.seen.map((c) => c.approved)).toEqual([false]);
  });

  it('a grant is for one tool in one conversation', () => {
    const gate = new MemoryApprovalGate();
    gate.grant('ses_1', 'act');
    expect([gate.isGranted('ses_1', 'act'), gate.isGranted('ses_2', 'act'), gate.isGranted('ses_1', 'other')]).toEqual([true, false, false]);
  });

  it('a preview that fails shows the plain arguments', async () => {
    const t = setup({ ...gated, preview: () => { throw new Error('x'); } });
    expect((await t.run({ args: { n: 3 } })).approval?.preview).toEqual({ n: 3 });
  });
});

describe('running', () => {
  it('does not start in a turn that was cancelled, and tells a running tool to stop on the deadline and on a cancel', async () => {
    const wait = { timeoutMs: 1000, execute: () => new Promise(() => undefined) };
    const late = setup(wait);
    const slow = late.run();
    await late.clock.advance(1000);
    expect(text(await slow)).toBe("'act' did not finish within 1 seconds and was stopped.");
    expect(late.seen[0]?.signal.aborted).toBe(true);
    const cut = setup(wait);
    const running = cut.run();
    await Promise.resolve();
    cut.abort.abort();
    expect(text(await running)).toBe("'act' was cancelled.");
    expect(text(await cut.run())).toBe("'act' was cancelled before it started.");
    expect(cut.seen).toHaveLength(1);
  });

  it('cuts long output and long errors, and masks secrets in both', async () => {
    const redact = (t: string) => t.replaceAll('SECRET', '***');
    const long = setup({ execute: () => ({ status: 'ok', content: [{ type: 'text', text: 'SECRET'.padEnd(120, 'x') }] }) }, { maxResultChars: 100, redact });
    const out = text(await long.run());
    expect(out.startsWith('***xxx')).toBe(true);
    expect(out).toMatch(/\n\[output cut: 17 more characters\]$/);
    expect(out.length).toBe(100 + '\n[output cut: 17 more characters]'.length);
    const exact = setup({ execute: () => 'y'.repeat(100) }, { maxResultChars: 100 });
    expect(text(await exact.run())).toBe('y'.repeat(100));
    const failing = setup({ execute: () => { throw new Error(`SECRET ${'z'.repeat(900)}`); } }, { redact });
    const err = text(await failing.run());
    expect(err).toContain('*** zzz');
    expect(err.length).toBeLessThan(530);
  });

  // TST-0537
  it('answers something usable for every odd thing a tool returns, and passes progress on', async () => {
    for (const odd of [null, undefined, 7]) expect(text(await setup({ execute: () => odd }).run())).toBe("'act' returned nothing usable.");
    expect((await setup({ execute: () => ({}) }).run()).result).toMatchObject({ status: 'ok', content: [] });
    expect((await setup({ execute: () => ({ content: [{ type: 'nonsense' }] }) }).run()).result.status).toBe('error');
    const told: unknown[] = [];
    await setup({ execute: (_a, ctx) => { ctx.progress?.({ progress: 1 }); return 'ok'; } }).run({ reportProgress: (id, name, u) => void told.push([id, name, u]) });
    expect(told).toEqual([['c1', 'act', { progress: 1 }]]);
  });
});

describe('a parameter the tool does not have', () => {
  const input = z.object({ agent: z.string().nullish(), steps: z.array(z.object({ do: z.string() })).optional() });

  it('the call runs, and the model is told what was left out and what there is', async () => {
    const t = setup({ input });
    const r = await t.run({ args: { spec: 'researcher', steps: [{ do: 'a' }, { do: 'b', when: 'later' }] } });
    expect(r.result.status).toBe('ok');
    expect(r.result.content).toEqual([{ type: 'text', text: 'done' }, { type: 'text', text: "Note: 'act' has no parameter spec, steps[1].when. Its parameters: agent, steps. It ran without that." }]);
    expect((await t.run({ args: { agent: 'researcher', steps: [{ do: 'a' }] } })).result.content).toHaveLength(1);
  });

  it('a call a person would have to approve is refused instead, before anybody is asked', async () => {
    const t = setup({ input, meta: { group: 'util', modes: ['x'], criticality: 'high', permission: 'approval_required' } } as never);
    const r = await t.run({ args: { spec: 'researcher' } });
    expect(text(r)).toBe("'act' was not run: it has no parameter spec. Its parameters: agent, steps. Correct the call and send it again.");
    expect(t.gate.requests).toEqual([]);
    expect(t.seen).toEqual([]);
    expect((await t.run({ args: { agent: 'researcher' } })).result.status).toBe('pending');
  });

  it('a tool that takes any parameter gets no note', async () => {
    const t = setup({ input: z.record(z.string(), z.unknown()) } as never);
    expect((await t.run({ args: { anything: 1 } })).result.content).toHaveLength(1);
    const loose = setup({ input: z.looseObject({ n: z.number().optional() }) } as never);
    expect((await loose.run({ args: { anything: 1 } })).result.content).toHaveLength(1);
  });
});
