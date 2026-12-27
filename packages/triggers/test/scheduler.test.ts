import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { FakeClock, FakeLlm, operator, testDsn } from '@oneagento/testkit';
import { silentLogger } from '@oneagento/kernel';
import { ConfigService, MemoryOverlayStore, SchemaRegistry, registerCoreSchema } from '@oneagento/config';
import { AgentCatalog, ApprovalService, EventBus, EventSink, Ingress, SessionHub, ToolPipeline, ToolRegistry, defineTool } from '@oneagento/engine';
import { ConversationStore, JobQueue, PendingCalls, SchedulesRepo, migrate, openDb } from '@oneagento/store';
import type { Db, RunAs } from '@oneagento/store';
import type { EngineEvent, SessionCommand } from '@oneagento/contracts';
import { registerTriggersSchema } from '../src/feature.ts';
import { FIRE_JOB, ScheduleError, Scheduler } from '../src/scheduler.ts';
import { schedulerTools } from '../src/tools.ts';
import type { SchedulerSettings } from '../src/scheduler.ts';

const at = (iso: string) => Date.parse(iso);
const runAs: RunAs = { userId: 'u1', role: 'member', memoryMode: 'private', trust: 'trusted' };

let db: Db;
let clock: FakeClock;
let repo: SchedulesRepo;
let jobs: JobQueue;
let store: ConversationStore;
let sent: { sessionId: string; command: SessionCommand; key: string }[];
let settings: SchedulerSettings;
let scheduler: Scheduler;
let failSubmit = false;

beforeEach(async () => {
  db = openDb({ dsn: testDsn() });
  expect((await migrate(db)).error).toBeUndefined();
  clock = new FakeClock(at('2026-12-02T08:00:00Z'));
  repo = new SchedulesRepo(db, () => clock.now());
  jobs = new JobQueue(db, clock);
  store = new ConversationStore(db, () => clock.now());
  sent = [];
  failSubmit = false;
  settings = { enabled: true, pollIntervalMs: 15_000, timezone: 'UTC', leaseMs: 60_000, maxAttempts: 3 };
  scheduler = new Scheduler({
    schedules: repo, jobs, store, clock, logger: silentLogger, settings: () => settings,
    submit: async (sessionId, command, key) => {
      if (failSubmit) throw new Error('inbox unavailable');
      sent.push({ sessionId, command, key });
    },
    open: async (principal, opts) => store.createSession({ ownerUserId: principal.userId, agent: opts.agent ?? 'default', title: opts.title, ...(opts.id ? { id: opts.id } : {}) }),
  });
});
afterEach(async () => {
  await db.destroy();
});

function must<T>(x: T | undefined): T {
  if (x === undefined) throw new Error('expected a value');
  return x;
}

async function pass(): Promise<void> {
  await scheduler.tick();
  await scheduler.dispatch();
}

describe('scheduler (spec 15 §4.7–4.9)', () => {
  it('refuses bad input with a message the agent can act on (NTF-092)', async () => {
    await expect(scheduler.create({ description: ' ', inSeconds: 60, runAs, createdBy: 'agent' })).rejects.toThrow(ScheduleError);
    await expect(scheduler.create({ description: 'x', fireAt: '2026-12-02T07:00:00Z', runAs, createdBy: 'agent' })).rejects.toThrow(/not in the future/);
    await expect(scheduler.create({ description: 'x', fireAt: '2026-12-03T09:00:00', runAs, createdBy: 'agent' })).rejects.toThrow(/has no timezone/);
    await expect(scheduler.create({ description: 'x', rule: 'hourly', runAs, createdBy: 'agent' })).rejects.toThrow(/unknown recurrence/);
    await expect(scheduler.create({ description: 'x', rule: 'daily:09:00', timezone: 'Mars/Base', runAs, createdBy: 'agent' })).rejects.toThrow(/unknown timezone/);
    await expect(scheduler.create({ description: 'x', runAs, createdBy: 'agent' })).rejects.toThrow(/say when/);
    // A recurrence alone starts at its next slot, in the schedule's timezone.
    const s = await scheduler.create({ description: 'stand-up notes', rule: 'daily:09:00', timezone: 'Asia/Colombo', runAs, createdBy: 'agent' });
    expect(s.nextFireAt).toBe(at('2026-12-03T03:30:00Z'));
  });

  it('delivers a one-time task into the conversation it was made in, as its creator, once', async () => {
    const origin = await store.createSession({ ownerUserId: 'u1', agent: 'default' });
    const s = await scheduler.create({ description: 'check the build', notes: 'branch main', inSeconds: 120, sessionId: origin.id, runAs, createdBy: 'agent' });
    expect(s.target).toBe('origin_session');
    await pass();
    expect(sent).toEqual([]);
    await clock.advance(120_000);
    await pass();
    await pass(); // a second poll does nothing more
    expect(sent).toHaveLength(1);
    const { sessionId, command, key } = must(sent[0]);
    expect(sessionId).toBe(origin.id);
    expect(key).toBe(`sched:${s.id}:${s.nextFireAt}`);
    expect(command).toMatchObject({ t: 'trigger_fire', jobId: s.id, source: 'schedule', trust: 'trusted', principal: { kind: 'system', userId: 'u1', role: 'member', memoryMode: 'private' } });
    const text = command.t === 'trigger_fire' ? (command.content[0] as { text: string }).text : '';
    expect(text).toContain('Task: check the build');
    expect(text).toContain('Notes: branch main');
    expect(text).toContain(`mark_task_done with job_id="${s.id}"`);
    expect(await repo.get(s.id)).toMatchObject({ status: 'fired', fireCount: 1 });
    expect(await scheduler.markDone(s.id)).toMatchObject({ status: 'done' });
  });

  it('a closed origin gets a new conversation; a named target reuses one (D-18)', async () => {
    const origin = await store.createSession({ ownerUserId: 'u1', agent: 'default' });
    await store.updateSession(origin.id, { state: 'closed' });
    await scheduler.create({ description: 'a', inSeconds: 60, sessionId: origin.id, runAs, createdBy: 'agent' });
    const named = await scheduler.create({ description: 'b', rule: 'interval:3600', inSeconds: 60, target: 'named_session', targetName: 'reports', runAs, createdBy: 'agent' });
    await clock.advance(60_000);
    await pass();
    expect(sent).toHaveLength(2);
    const fresh = must(sent.find((x) => x.command.t === 'trigger_fire' && x.command.jobId !== named.id));
    expect(fresh.sessionId).not.toBe(origin.id);
    expect((await store.getSession(fresh.sessionId))?.title).toBe('Scheduled: a');
    const first = must(sent.find((x) => x.command.t === 'trigger_fire' && x.command.jobId === named.id)).sessionId;
    await clock.advance(3_600_000);
    await pass();
    expect(sent).toHaveLength(3);
    expect(must(sent[2]).sessionId).toBe(first);
  });

  it('after downtime a series fires once and stays on its grid; catch_up none skips (NTF-093)', async () => {
    const latest = await scheduler.create({ description: 'a', rule: 'interval:3600', inSeconds: 3600, runAs, createdBy: 'agent' });
    const none = await scheduler.create({ description: 'b', rule: 'interval:3600', inSeconds: 3600, catchUp: 'none', runAs, createdBy: 'agent' });
    await clock.advance(5 * 3_600_000 + 20 * 60_000); // down for five hours
    await pass();
    expect(sent.map((x) => x.command.t === 'trigger_fire' && x.command.jobId)).toEqual([latest.id]);
    const grid = latest.firstFireAt + 5 * 3_600_000;
    expect((await repo.get(latest.id))?.nextFireAt).toBe(grid);
    expect((await repo.get(none.id))?.nextFireAt).toBe(grid);
    expect((await repo.get(none.id))?.fireCount).toBe(0);
    // The run says it is late and that the missed runs are folded into it, so the agent does it once.
    const text = JSON.stringify(must(sent[0]).command);
    expect(text).toContain('This run is 4 hours late');
    expect(text).toContain('4 later runs were missed too and are folded into this one');
  });

  it('a run claimed on time says nothing about being late', async () => {
    await scheduler.create({ description: 'a', rule: 'interval:3600', inSeconds: 60, runAs, createdBy: 'agent' });
    await clock.advance(60_000);
    await pass();
    await clock.advance(3_600_000);
    await pass();
    expect(sent).toHaveLength(2);
    for (const x of sent) expect(JSON.stringify(x.command)).not.toContain('late');
  });

  it('a failed delivery is retried, not lost, and not doubled (D-DELIVERY)', async () => {
    const s = await scheduler.create({ description: 'x', inSeconds: 60, runAs, createdBy: 'agent' });
    await clock.advance(60_000);
    failSubmit = true;
    await pass();
    expect(sent).toEqual([]);
    failSubmit = false;
    await clock.advance(4_000);
    await scheduler.dispatch();
    expect(sent).toEqual([]); // still backing off
    await clock.advance(2_000);
    await scheduler.dispatch();
    expect(sent).toHaveLength(1);
    expect(must(sent[0]).key).toBe(`sched:${s.id}:${s.nextFireAt}`);
    expect(await jobs.lease([FIRE_JOB], 1000, 10)).toEqual([]);
  });

  it('a retried run that opens a new conversation reuses it, so it runs once', async () => {
    const s = await scheduler.create({ description: 'x', inSeconds: 60, catchUp: 'none', runAs, createdBy: 'agent' });
    await clock.advance(10 * 60_000); // late, but a one-time task still runs (catch_up only skips repeats)
    await scheduler.tick();
    // The first delivery reached the inbox, then the process died before the job was completed.
    const [job] = await jobs.lease([FIRE_JOB], 1000, 1);
    await (scheduler as unknown as { deliver(p: unknown): Promise<void> }).deliver(must(job).payload);
    await clock.advance(2000); // the lease runs out; another worker takes the job
    await scheduler.dispatch();
    expect(sent).toHaveLength(2);
    expect(must(sent[1]).sessionId).toBe(must(sent[0]).sessionId);
    expect(must(sent[1]).key).toBe(must(sent[0]).key); // the inbox drops the repeat
    expect((await store.listSessions({ ownerUserId: 'u1' })).length).toBe(1);
    expect((await repo.get(s.id))?.status).toBe('fired');
  });

  it('TST-1116 TST-1119: pause, resume onto the next slot, edit, cancel (NTF-123, 133–135)', async () => {
    const s = await scheduler.create({ description: 'x', rule: 'interval:3600', inSeconds: 60, runAs, createdBy: 'agent' });
    expect(await scheduler.pause(s.id)).toBe(true);
    await clock.advance(2 * 3_600_000);
    await pass();
    expect(sent).toEqual([]);
    expect(await scheduler.resume(s.id)).toBe(true);
    const resumed = await repo.get(s.id);
    expect(resumed?.nextFireAt).toBeGreaterThan(clock.now());
    expect(((must(resumed).nextFireAt as number) - s.firstFireAt) % 3_600_000).toBe(0);
    const edited = await scheduler.edit(s.id, { description: 'y', fireAt: '2026-12-05T10:00:00Z' });
    expect(edited).toMatchObject({ description: 'y', nextFireAt: at('2026-12-05T10:00:00Z') });
    await expect(scheduler.edit(s.id, { fireAt: '2026-12-01T10:00:00Z' })).rejects.toThrow(/not in the future/);
    expect(await scheduler.cancel(s.id)).toBe(true);
    await expect(scheduler.edit(s.id, { description: 'z' })).rejects.toThrow(/only a pending schedule/);
    expect(await scheduler.cancel(s.id)).toBe(false);
  });

  it('runs with the lower of the rights it was made with and the role\'s rights now (D-19)', async () => {
    const limited = new Scheduler({
      schedules: repo, jobs, store, clock, logger: silentLogger, settings: () => settings,
      submit: async (sessionId, command, key) => void sent.push({ sessionId, command, key }),
      open: async (principal, opts) => store.createSession({ ownerUserId: principal.userId, agent: opts.agent ?? 'default', title: opts.title, ...(opts.id ? { id: opts.id } : {}) }),
      // The role was cut down after the schedule was made.
      principalFor: (r) => ({ id: 'system', kind: 'system', userId: r.userId, role: r.role, scopes: ['chat:send'], trust: 'trusted', memoryMode: 'none', limits: {}, attributes: {} }),
    });
    await limited.create({ description: 'x', inSeconds: 60, runAs: { ...runAs, trust: 'untrusted' }, createdBy: 'agent' });
    await clock.advance(60_000);
    await limited.tick();
    await limited.dispatch();
    expect(sent[0]?.command).toMatchObject({ trust: 'untrusted', principal: { memoryMode: 'none', trust: 'untrusted', scopes: ['chat:send'] } });
  });

  it('TST-1134 TST-1135: a new poll interval applies at once, and never faster than once a second', async () => {
    const real = new FakeClock(Date.now());
    let polls = 0;
    const live = new Scheduler({
      schedules: { due: async () => { polls++; return []; } } as unknown as SchedulesRepo,
      jobs, store, clock: real, logger: silentLogger, settings: () => settings,
      submit: async () => undefined,
      open: async (principal, opts) => store.createSession({ ownerUserId: principal.userId, agent: opts.agent ?? 'default', title: opts.title }),
    });
    settings.pollIntervalMs = 3_600_000;
    live.start();
    while (polls < 1) await new Promise((r) => setTimeout(r, 5));
    await new Promise((r) => setTimeout(r, 50));
    expect(polls).toBe(1); // waiting an hour
    settings.pollIntervalMs = 0; // a zero slipping past validation still waits a second
    live.poke();
    while (polls < 2) await new Promise((r) => setTimeout(r, 5));
    await new Promise((r) => setTimeout(r, 300));
    expect(polls).toBe(2);
    await new Promise((r) => setTimeout(r, 900));
    expect(polls).toBe(3);
    live.stop();
  });

  it('TST-1128 TST-1129: the agent\'s tools point at paused tasks a filter hides, cancel a paused one, and refuse another user\'s', async () => {
    const tools = new Map(schedulerTools(() => scheduler).map((t) => [t.name, t]));
    const session = await store.createSession({ ownerUserId: 'u1', agent: 'default' });
    const ctx = (userId: string) => ({ session, turnId: 't', callId: 'c', principal: { ...operator(), userId }, trust: 'trusted' as const, signal: new AbortController().signal, logger: silentLogger, clock, inject: () => undefined });
    const run = async (name: string, args: Record<string, unknown>, userId = 'u1') => {
      const tool = must(tools.get(name));
      const out = await tool.execute(tool.input.parse(args), ctx(userId));
      return typeof out === 'string' ? out : JSON.stringify(out);
    };
    const s = await scheduler.create({ description: 'water the plants', inSeconds: 3600, runAs, createdBy: 'agent' });
    await scheduler.pause(s.id);
    expect(await run('list_scheduled_tasks', { status_filter: 'pending' })).toBe('No scheduled tasks found (filter: pending).\n1 paused task(s) not shown; use status_filter "paused" or "active" to see them.');
    expect(await run('list_scheduled_tasks', { status_filter: 'paused' })).toContain(`${s.id} | paused`);
    expect(await run('list_scheduled_tasks', {})).toContain(`${s.id} | paused`); // active includes paused
    expect(await run('cancel_scheduled_task', { job_id: s.id }, 'u2')).toMatch(/no scheduled task .* of yours/);
    expect(await run('edit_scheduled_task', { job_id: s.id, task_description: 'x' }, 'u2')).toMatch(/no scheduled task .* of yours/);
    expect(await run('cancel_scheduled_task', { job_id: s.id })).toBe(`Cancelled task ${s.id}.`);
    expect((await repo.get(s.id))?.status).toBe('cancelled');
  });

  it('mark_task_done refuses another user\'s task, like cancel and edit (spec 06 D-15)', async () => {
    const tools = new Map(schedulerTools(() => scheduler).map((t) => [t.name, t]));
    const session = await store.createSession({ ownerUserId: 'u1', agent: 'default' });
    const ctx = (userId: string) => ({ session, turnId: 't', callId: 'c', principal: { ...operator(), userId }, trust: 'trusted' as const, signal: new AbortController().signal, logger: silentLogger, clock, inject: () => undefined });
    const run = async (name: string, args: Record<string, unknown>, userId = 'u1') => {
      const tool = must(tools.get(name));
      const out = await tool.execute(tool.input.parse(args), ctx(userId));
      return typeof out === 'string' ? out : JSON.stringify(out);
    };
    const s = await scheduler.create({ description: 'water the plants', inSeconds: 60, runAs, createdBy: 'agent' });
    await clock.advance(60_000);
    await scheduler.tick();
    expect((await repo.get(s.id))?.status).toBe('fired');
    expect(await run('mark_task_done', { job_id: s.id }, 'u2')).toMatch(/no scheduled task .* of yours/);
    expect((await repo.get(s.id))?.status).toBe('fired');
    expect(await run('mark_task_done', { job_id: s.id })).toBe(`Task ${s.id} marked done.`);
    expect((await repo.get(s.id))?.status).toBe('done');
  });

  it('a run queued before a cancel is not delivered', async () => {
    const s = await scheduler.create({ description: 'x', inSeconds: 60, runAs, createdBy: 'agent' });
    await clock.advance(60_000);
    await scheduler.tick();
    await scheduler.cancel(s.id);
    await scheduler.dispatch();
    expect(sent).toEqual([]);
  });

  it('seeds config schedules by id: create, update, cancel when removed', async () => {
    await scheduler.seed([{ id: 'report', description: 'daily report', rule: 'daily:09:00', enabled: true, runAs }]);
    const s = await repo.byConfigId('report');
    expect(s).toMatchObject({ createdBy: 'config', target: 'named_session', targetName: 'config:report', nextFireAt: at('2026-12-02T09:00:00Z') });
    await scheduler.seed([{ id: 'report', description: 'daily report', rule: 'daily:09:00', enabled: true, runAs }]);
    expect(await repo.list()).toHaveLength(1);
    await scheduler.seed([{ id: 'report', description: 'daily report v2', rule: 'daily:10:00', enabled: true, runAs }]);
    expect(await repo.get(must(s).id)).toMatchObject({ description: 'daily report v2', rule: 'daily:10:00', nextFireAt: at('2026-12-02T10:00:00Z') });
    await scheduler.seed([]);
    expect((await repo.get(must(s).id))?.status).toBe('cancelled');
  });
});

describe('scheduler fixes (spec 15 D-17, D-19, D-20)', () => {
  it('mark_task_done refuses another user\'s task, and leaves it as it was (D-19)', async () => {
    const tools = new Map(schedulerTools(() => scheduler).map((t) => [t.name, t]));
    const session = await store.createSession({ ownerUserId: 'u1', agent: 'default' });
    const tool = must(tools.get('mark_task_done'));
    const ctx = (userId: string) => ({ session, turnId: 't', callId: 'c', principal: { ...operator(), userId }, trust: 'trusted' as const, signal: new AbortController().signal, logger: silentLogger, clock, inject: () => undefined });
    const s = await scheduler.create({ description: 'send the invoice', inSeconds: 3600, runAs, createdBy: 'agent' });
    const out = await tool.execute(tool.input.parse({ job_id: s.id }), ctx('u2'));
    expect(out).toEqual({ status: 'error', content: `Error: no scheduled task '${s.id}' of yours` });
    expect((await repo.get(s.id))?.status).toBe('pending');
    await clock.advance(3600_000);
    await pass();
    expect(await tool.execute(tool.input.parse({ job_id: s.id }), ctx('u2'))).toMatchObject({ status: 'error' });
    expect((await repo.get(s.id))?.status).toBe('fired');
    expect(String(await tool.execute(tool.input.parse({ job_id: s.id }), ctx('u1')))).toBe(`Task ${s.id} marked done.`);
  });

  it('scheduler.enabled is the operator\'s: an agent\'s change is refused; turning it off stops polling and on resumes at once (D-20)', async () => {
    const registry = new SchemaRegistry();
    registerCoreSchema(registry);
    registerTriggersSchema(registry);
    const config = new ConfigService({ registry, store: new MemoryOverlayStore(), sources: () => ({ instance: { text: 'scheduler:\n  poll_interval_seconds: 3600\n', source: 'agento.yaml' }, profile: () => undefined, env: {} }) });
    // Even approved (what the self-config tools send), an agent may not switch the scheduler.
    const refused = config.patch([{ path: 'scheduler.enabled', value: false }], { kind: 'agent', id: 'sess-1', via: 'agent', approved: true });
    expect(refused.rejected[0]?.reason).toMatch(/only an operator/);
    expect(config.get('scheduler.enabled')).toBe(true);

    let polls = 0;
    const live = new Scheduler({
      schedules: { due: async () => { polls++; return []; } } as unknown as SchedulesRepo,
      jobs, store, clock: new FakeClock(Date.now()), logger: silentLogger,
      settings: () => ({ enabled: config.get<boolean>('scheduler.enabled'), pollIntervalMs: config.get<number>('scheduler.poll_interval_seconds') * 1000, timezone: 'UTC', leaseMs: 60_000, maxAttempts: 3 }),
      submit: async () => undefined,
      open: async (principal, opts) => store.createSession({ ownerUserId: principal.userId, agent: opts.agent ?? 'default', title: opts.title }),
    });
    config.subscribe('scheduler', () => live.poke()); // as triggersFeature wires it
    const settle = () => new Promise((r) => setTimeout(r, 30));
    live.start();
    await settle();
    expect(polls).toBe(1); // then waits an hour
    const op = { kind: 'operator' as const, id: 'op', via: 'api' as const };
    expect(config.patch([{ path: 'scheduler.enabled', value: false }], op).applied).toHaveLength(1);
    await settle();
    expect(polls).toBe(1); // woken by the change, but off: nothing looked at
    expect(config.patch([{ path: 'scheduler.enabled', value: true }], op).applied).toHaveLength(1);
    await settle();
    expect(polls).toBe(2); // on again: polled at once, not an hour later
    live.stop();
  });

  it('dispatch hands the run to the conversation and returns while its turn is still running (D-17)', async () => {
    const events: EngineEvent[] = [];
    const bus = new EventBus();
    bus.subscribeAll((e) => events.push(e));
    const pending = new PendingCalls(db, () => clock.now());
    const registry = new ToolRegistry();
    let release: (() => void) | undefined;
    registry.add(defineTool({
      name: 'slow', description: 'Waits until released.', input: z.object({}), meta: { group: 'util', modes: ['r'], criticality: 'low', permission: 'auto' },
      execute: async () => { await new Promise<void>((r) => { release = r; }); return 'done'; },
    }));
    const llm = new FakeLlm([{ toolCalls: [{ name: 'slow', args: {} }] }, { text: 'Report sent.' }]);
    const agents = new AgentCatalog({ get: <T,>(path: string) => ({ 'agents.default': 'assistant' } as Record<string, unknown>)[path] as T });
    const holder: { hub?: SessionHub } = {};
    const approvals = new ApprovalService({ pending, store, clock, ttlMs: 60_000, submit: async (id, command) => void (await holder.hub?.submit(id, command)) });
    const hub = new SessionHub({ store, pending, events: new EventSink(store, bus, clock), llm, registry, pipeline: new ToolPipeline({ registry, approvals, clock }), approvals, agents, clock, logger: silentLogger });
    holder.hub = hub;
    const ingress = new Ingress({ hub, store, agents, clock });
    const real = new Scheduler({
      schedules: repo, jobs, store, clock, logger: silentLogger, settings: () => settings,
      submit: (id, command, key) => hub.submit(id, command, key), // what triggersFeature passes
      open: (principal, opts) => ingress.open(principal, opts),
    });
    try {
      await real.create({ description: 'send the weekly report', inSeconds: 60, runAs, createdBy: 'agent' });
      await clock.advance(60_000);
      expect(await real.tick()).toBe(1);
      expect(await real.dispatch()).toBe(1); // returned: the run is in the conversation's inbox
      const until = async (ok: () => boolean) => { for (let i = 0; i < 500 && !ok(); i++) await new Promise((r) => setTimeout(r, 2)); expect(ok()).toBe(true); };
      await until(() => release !== undefined);
      // The turn is still running (its tool is waiting), and the job is already done.
      expect(events.some((e) => e.type === 'turn.completed')).toBe(false);
      expect(await jobs.lease([FIRE_JOB], 60_000, 10)).toEqual([]);
      release?.();
      await until(() => events.some((e) => e.type === 'turn.completed'));
    } finally {
      await hub.stop();
    }
  });
});
