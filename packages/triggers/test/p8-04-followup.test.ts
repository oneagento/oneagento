import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeClock, operator, testDsn } from '@oneagento/testkit';
import { silentLogger } from '@oneagento/kernel';
import { Principal } from '@oneagento/contracts';
import type { SessionCommand } from '@oneagento/contracts';
import { ConversationStore, HeartbeatRepo, JobQueue, SchedulesRepo, migrate, openDb } from '@oneagento/store';
import type { Db, RunAs } from '@oneagento/store';
import { Heartbeat, HEARTBEAT_HISTORY } from '../src/heartbeat.ts';
import type { HeartbeatSettings } from '../src/heartbeat.ts';
import { Scheduler } from '../src/scheduler.ts';
import { schedulerTools } from '../src/tools.ts';

const at = (iso: string) => Date.parse(iso);
const MIN = 60_000;

let db: Db;
let clock: FakeClock;
let store: ConversationStore;

beforeEach(async () => {
  db = openDb({ dsn: testDsn() });
  expect((await migrate(db)).error).toBeUndefined();
  clock = new FakeClock(at('2026-12-02T08:00:00Z'));
  store = new ConversationStore(db, () => clock.now());
});
afterEach(async () => {
  await db.destroy();
});

describe('mark_task_done on a one-time task that has not come due (#88)', () => {
  const runAs: RunAs = { userId: 'u1', role: 'member', memoryMode: 'private', trust: 'trusted' };
  let repo: SchedulesRepo;
  let scheduler: Scheduler;
  let sent: SessionCommand[];

  beforeEach(() => {
    repo = new SchedulesRepo(db, () => clock.now());
    sent = [];
    scheduler = new Scheduler({
      schedules: repo, jobs: new JobQueue(db, clock), store, clock, logger: silentLogger,
      settings: () => ({ enabled: true, pollIntervalMs: 15_000, timezone: 'UTC', leaseMs: 60_000, maxAttempts: 3 }),
      submit: async (_sessionId, command) => void sent.push(command),
      open: async (principal, opts) => store.createSession({ ownerUserId: principal.userId, agent: opts.agent ?? 'default', title: opts.title, ...(opts.id ? { id: opts.id } : {}) }),
    });
  });

  async function markDone(jobId: string): Promise<string> {
    const tool = schedulerTools(() => scheduler).find((t) => t.name === 'mark_task_done');
    if (!tool) throw new Error('no mark_task_done');
    const session = await store.createSession({ ownerUserId: 'u1', agent: 'default' });
    const ctx = { session, turnId: 't', callId: 'c', principal: { ...operator(), userId: 'u1' }, trust: 'trusted' as const, signal: new AbortController().signal, logger: silentLogger, clock, inject: () => undefined };
    return String(await tool.execute(tool.input.parse({ job_id: jobId }), ctx));
  }

  it('finishes the task with no next run, says so, and it never fires', async () => {
    const s = await scheduler.create({ description: 'send the invoice', inSeconds: 3600, runAs, createdBy: 'agent' });
    const reply = await markDone(s.id);
    expect(reply).toBe(`Task ${s.id} marked done before it came due; it is finished and will not run.`);
    expect(reply).not.toContain('repeats');
    const after = await repo.get(s.id);
    expect(after?.status).toBe('done');
    expect(after?.nextFireAt).toBeUndefined();
    expect(after?.lastDoneAt).toBe(clock.now());
    await clock.advance(2 * 3600_000);
    await scheduler.tick();
    await scheduler.dispatch();
    expect(sent).toEqual([]);
    expect(await markDone(s.id)).toBe(`Task ${s.id} is already done.`);
  });

  it('a paused one-time task is finished too; a repeating one keeps its next run', async () => {
    const once = await scheduler.create({ description: 'once', inSeconds: 3600, runAs, createdBy: 'agent' });
    await scheduler.pause(once.id);
    expect(await markDone(once.id)).toMatch(/finished and will not run/);
    expect((await repo.get(once.id))?.status).toBe('done');
    const series = await scheduler.create({ description: 'daily', rule: 'daily:09:00', runAs, createdBy: 'agent' });
    expect(await markDone(series.id)).toMatch(/recorded as done; it repeats \(daily:09:00\), next /);
    expect(await repo.get(series.id)).toMatchObject({ status: 'pending', nextFireAt: at('2026-12-02T09:00:00Z') });
  });
});

describe('heartbeat usage goes to the user the check-in ran as (#86)', () => {
  it('after heartbeat.user_id changes, check-ins count for the new user, not the first one', async () => {
    const repo = new HeartbeatRepo(db, () => clock.now());
    const settings: HeartbeatSettings = { enabled: true, intervalMs: 30 * MIN, prompt: 'Routine check.', quietHours: [], timezone: 'UTC', timeoutMs: 10_000, archiveDays: 14, runAs: { userId: 'first', role: 'operator' } };
    const turns = new Map<string, Promise<void>>();
    const hb = new Heartbeat({
      repo, store, clock, logger: silentLogger, settings: () => settings,
      principalFor: (userId, role) => Principal.parse({ id: 'system', kind: 'system', userId, role, scopes: ['*'], trust: 'trusted', memoryMode: 'private' }),
      // A stand-in engine that finishes its turn as runTurn does: credited to the principal it ran as.
      submit: async (sessionId, command) => {
        if (command.t !== 'trigger_fire') return;
        turns.set(sessionId, (async () => {
          await store.appendMessage({ sessionId, role: 'assistant', parts: [{ type: 'text', text: 'nothing to do' }] });
          const turn = await store.startTurn({ sessionId, trigger: 'heartbeat', trust: 'trusted' });
          await store.completeTurn(turn.id, { status: 'ok', usage: { inputTokens: 40, outputTokens: 2 }, userId: command.principal?.userId });
          await store.appendEvent({ sessionId, type: 'turn.completed', payload: { messageId: 'm', text: 'nothing to do', usage: { inputTokens: 40, outputTokens: 2 }, steps: 1, ledger: [], suspended: false } });
        })());
      },
      idle: async (sessionId) => { await turns.get(sessionId); },
      cancel: () => true,
    });
    const dayStart = at('2026-12-02T00:00:00Z');
    expect(await hb.tick()).toMatchObject({ status: 'ok' });
    expect(await store.tokensUsedSince('first', dayStart)).toBe(42);
    // heartbeat-history stays owned by the first user; the next check-in runs as the new one.
    settings.runAs = { userId: 'second', role: 'operator' };
    await clock.advance(30 * MIN);
    expect(await hb.tick()).toMatchObject({ status: 'ok' });
    expect((await store.getSession(HEARTBEAT_HISTORY))?.ownerUserId).toBe('first');
    expect(await store.tokensUsedSince('first', dayStart)).toBe(42);
    expect(await store.tokensUsedSince('second', dayStart)).toBe(42);
    hb.stop();
  });
});
