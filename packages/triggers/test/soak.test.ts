import { describe, expect, it } from 'vitest';
import { Principal } from '@oneagento/contracts';
import type { SessionCommand } from '@oneagento/contracts';
import { silentLogger } from '@oneagento/kernel';
import { ConversationStore, HeartbeatRepo, JobQueue, SchedulesRepo, migrate, openDb } from '@oneagento/store';
import type { RunAs } from '@oneagento/store';
import { FakeClock, testDsn } from '@oneagento/testkit';
import { HEARTBEAT_HISTORY, Heartbeat } from '../src/heartbeat.ts';
import type { HeartbeatSettings } from '../src/heartbeat.ts';
import { Scheduler } from '../src/scheduler.ts';
import type { SchedulerSettings } from '../src/scheduler.ts';

/**
 * G5 soak (plan Phase 5 exit gate): 72 hours of a server bot's triggers in simulated time —
 * hourly, daily, cron and one-time schedules, a 30-minute heartbeat with notes — through
 * restarts that cut work off at the worst moments: after a run reached the inbox but before
 * its job was marked done, while claiming an occurrence, and in the middle of a check-in.
 * Deliveries also fail now and then. Afterwards every occurrence ran exactly once (the inbox
 * key absorbs repeats, as the engine's does), no check-in ran twice, and no note was lost.
 */

const START = Date.parse('2026-12-07T00:00:00Z');
const HOURS = 72;
const END = START + HOURS * 3_600_000;
const STEP = 15_000;
const MIN = 60_000;
const runAs: RunAs = { userId: 'owner', role: 'operator', memoryMode: 'private', trust: 'trusted' };

class Crash extends Error {}

/** A job queue whose process "dies": after `crash()` it can no longer write. */
class CrashableJobs extends JobQueue {
  dead = false;
  override async complete(id: string): Promise<void> {
    if (this.dead) throw new Crash('process died');
    return super.complete(id);
  }
  override async fail(...args: Parameters<JobQueue['fail']>): ReturnType<JobQueue['fail']> {
    if (this.dead) throw new Crash('process died');
    return super.fail(...args);
  }
}

/** Seeded, so a failure reproduces. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

describe('G5 soak: 72 h of schedules and heartbeat through restarts', () => {
  it('runs every occurrence once and every check-in at most once, losing nothing', async () => {
    const random = rng(20261210);
    const db = openDb({ dsn: testDsn() });
    expect((await migrate(db)).error).toBeUndefined();
    const clock = new FakeClock(START);
    const store = new ConversationStore(db, () => clock.now());
    const repo = new SchedulesRepo(db, () => clock.now());
    const notesRepo = new HeartbeatRepo(db, () => clock.now());

    // The engine's inbox: a repeated key is stored once (hub idempotency).
    const inbox = new Set<string>();
    const runs = new Set<string>();
    let submits = 0;
    let failNextSubmit = false;
    const accept = (key: string, command: SessionCommand) => {
      submits++;
      if (inbox.has(key)) return;
      inbox.add(key);
      if (command.t === 'trigger_fire') runs.add(key);
    };

    const schedulerSettings: SchedulerSettings = { enabled: true, pollIntervalMs: STEP, timezone: 'UTC', leaseMs: MIN, maxAttempts: 5 };
    let crashAfterSubmit = false;
    let crashOnClaim = false;
    const makeScheduler = () => {
      const jobs = new CrashableJobs(db, clock);
      // A claim cut off before it commits is rolled back by the database: as if it never started.
      const schedules = Object.create(repo) as SchedulesRepo;
      schedules.fire = async (...args) => {
        if (crashOnClaim) {
          crashOnClaim = false;
          jobs.dead = true;
          throw new Crash('process died while claiming');
        }
        return repo.fire(...args);
      };
      const scheduler = new Scheduler({
        schedules, jobs, store, clock, logger: silentLogger, settings: () => schedulerSettings,
        submit: async (_sessionId, command, key) => {
          if (jobs.dead) throw new Crash('process died');
          if (failNextSubmit) {
            failNextSubmit = false;
            throw new Error('inbox briefly unavailable');
          }
          accept(key, command);
          if (crashAfterSubmit) {
            // In the inbox, but the job is never marked done.
            crashAfterSubmit = false;
            jobs.dead = true;
            throw new Crash('process died after delivering');
          }
        },
        open: async (principal, opts) => store.createSession({ ownerUserId: principal.userId, agent: opts.agent ?? 'default', title: opts.title, ...(opts.id ? { id: opts.id } : {}) }),
      });
      return { scheduler, jobs };
    };

    // The heartbeat's engine stand-in: a check-in answers at once, unless the process dies in it.
    const heartbeatSettings: HeartbeatSettings = { enabled: true, intervalMs: 30 * MIN, prompt: 'Routine check.', quietHours: [], timezone: 'UTC', timeoutMs: 3_600_000, archiveDays: 14, runAs: { userId: 'owner', role: 'operator' } };
    let crashInCheckIn = false;
    const checkIns: { slot: number; at: number }[] = [];
    const makeHeartbeat = () => {
      const turns = new Map<string, Promise<void>>();
      let dead = false;
      const hb = new Heartbeat({
        repo: notesRepo, store, clock, logger: silentLogger, settings: () => heartbeatSettings,
        principalFor: (userId, role) => Principal.parse({ id: 'system', kind: 'system', userId, role, scopes: ['*'], trust: 'trusted', memoryMode: 'private' }),
        submit: async (sessionId, command, key) => {
          if (dead) throw new Crash('process died');
          accept(`${sessionId}:${key}`, command);
          if (command.t !== 'trigger_fire') return;
          checkIns.push({ slot: parseInt(command.jobId.replace(/^hb_/, ''), 36), at: clock.now() });
          await store.appendMessage({ sessionId, role: 'system_event', parts: command.content, author: { kind: 'engine' }, meta: { eventKind: 'trigger', trust: command.trust } });
          if (crashInCheckIn) {
            crashInCheckIn = false;
            dead = true;
            turns.set(sessionId, new Promise<void>(() => undefined)); // never finishes: the process is gone
            return;
          }
          await store.appendMessage({ sessionId, role: 'assistant', parts: [{ type: 'text', text: 'All fine.' }] });
          await store.appendEvent({ sessionId, type: 'turn.completed', payload: { messageId: 'm', text: 'All fine.', usage: { inputTokens: 1, outputTokens: 1 }, steps: 1 } } as never);
        },
        idle: async (sessionId) => {
          await turns.get(sessionId);
        },
        cancel: () => true,
      });
      return { hb, kill: () => { dead = true; } };
    };

    // What the bot is asked to do.
    const operator = Principal.parse({ id: 'op', kind: 'operator', userId: 'owner', role: 'operator', scopes: ['*'], trust: 'trusted', memoryMode: 'private' });
    const chat = await store.createSession({ ownerUserId: 'owner', agent: 'default' });
    const boot = makeScheduler();
    const expected = new Set<string>();
    const add = async (input: Parameters<Scheduler['create']>[0], times: number[]) => {
      const s = await boot.scheduler.create({ ...input, sessionId: chat.id, target: 'origin_session' });
      for (const t of times) if (t <= END) expected.add(`sched:${s.id}:${t}`);
    };
    const every = (first: number, ms: number) => Array.from({ length: Math.floor((END - first) / ms) + 1 }, (_, k) => first + k * ms);
    await add({ description: 'hourly backup check', rule: 'interval:3600', fireAt: new Date(START + 5 * MIN).toISOString(), runAs, createdBy: 'agent' }, every(START + 5 * MIN, 3_600_000));
    await add({ description: 'morning digest', rule: 'daily:09:00', fireAt: new Date(START + 9 * 3_600_000).toISOString(), runAs, createdBy: 'agent' }, every(START + 9 * 3_600_000, 86_400_000));
    await add({ description: 'queue depth', rule: 'cron:*/20 * * * *', fireAt: new Date(START + 20 * MIN).toISOString(), runAs, createdBy: 'agent' }, every(START + 20 * MIN, 20 * MIN));
    for (let i = 0; i < 40; i++) {
      const at = START + Math.floor(random() * (HOURS - 1) * 3600 + 120) * 1000;
      await add({ description: `one-off ${i}`, fireAt: new Date(at).toISOString(), runAs, createdBy: 'agent' }, [at]);
    }

    let current = boot;
    let heart = makeHeartbeat();
    const crashes = { afterDelivery: 0, whileClaiming: 0, inCheckIn: 0, clean: 0 };
    let notesLeft = 0;
    let nextRestart = START + (3 + random() * 6) * 3_600_000;

    const restart = async () => {
      current.jobs.dead = true;
      heart.kill();
      heart.hb.stop();
      // Down for up to 3 minutes; then a fresh process over the same database.
      await clock.advance(Math.floor(random() * 12) * STEP);
      current = makeScheduler();
      heart = makeHeartbeat();
      await heart.hb.sweepInterrupted();
    };

    while (clock.now() <= END + 15 * MIN) {
      const live = clock.now() <= END;
      if (live && random() < 0.02) failNextSubmit = true;
      if (live && random() < 0.002) {
        await notesRepo.addNote({ content: `disk at ${Math.floor(random() * 100)}%`, source: 'web', authorUserId: 'owner', authorId: operator.id, trust: 'trusted' });
        notesLeft++;
      }
      if (live && clock.now() >= nextRestart) {
        nextRestart = clock.now() + (3 + random() * 6) * 3_600_000;
        const mode = Math.floor(random() * 4);
        if (mode === 0) { crashAfterSubmit = true; crashes.afterDelivery++; }
        else if (mode === 1) { crashOnClaim = true; crashes.whileClaiming++; }
        else if (mode === 2) { crashInCheckIn = true; crashes.inCheckIn++; }
        else crashes.clean++;
        if (mode === 3) await restart();
      }
      try {
        await current.scheduler.tick();
        await current.scheduler.dispatch();
      } catch (err) {
        if (!(err instanceof Crash)) throw err;
      }
      if (current.jobs.dead) await restart();
      if (crashInCheckIn) {
        // The next check-in dies part way; wait for its slot, then restart.
        const pending = heart.hb.tick();
        const settled = await Promise.race([pending.then(() => 'done' as const), new Promise<'hung'>((r) => setTimeout(() => r('hung'), 20))]);
        if (settled === 'hung') await restart();
      } else {
        await heart.hb.tick();
      }
      await clock.advance(STEP);
    }
    heart.hb.stop();

    // Schedules: every occurrence up to the end ran exactly once (one inbox entry, its key
    // naming the occurrence), and nothing ran off its schedule.
    const fireAt = (key: string) => Number(key.split(':').at(-1));
    const scheduled = [...runs].filter((k) => k.startsWith('sched:') && fireAt(k) <= END);
    expect(scheduled.filter((k) => !expected.has(k))).toEqual([]);
    expect([...expected].filter((k) => !runs.has(k))).toEqual([]);
    expect(scheduled).toHaveLength(expected.size);
    // Repeats did reach the inbox after crashes, and were absorbed there.
    expect(submits).toBeGreaterThan(inbox.size);
    // No run left behind in the queue.
    const left = await db.selectFrom('jobs').select(['status']).where('status', '!=', 'done').execute();
    expect(left).toEqual([]);

    // Heartbeat: never two check-ins for one slot or closer than the interval; at most a few
    // slots lost to crashes and downtime; every check-in's conversation archived.
    const slots = checkIns.map((c) => c.slot);
    expect(new Set(slots).size).toBe(slots.length);
    for (let i = 1; i < slots.length; i++) expect((slots[i] ?? 0) - (slots[i - 1] ?? 0)).toBeGreaterThanOrEqual(30 * MIN);
    expect(checkIns.length).toBeGreaterThanOrEqual(HOURS * 2 - crashes.inCheckIn - 2 * (crashes.afterDelivery + crashes.whileClaiming + crashes.inCheckIn + crashes.clean));
    expect(checkIns.length).toBeLessThanOrEqual(HOURS * 2 + 1);
    expect((await store.listSessions({ kind: 'heartbeat' })).map((s) => s.id)).toEqual([HEARTBEAT_HISTORY]);
    // Every note was seen by a finished check-in.
    expect(notesLeft).toBeGreaterThan(0);
    expect(await notesRepo.unread()).toEqual([]);
    expect(crashes.afterDelivery + crashes.whileClaiming + crashes.inCheckIn).toBeGreaterThanOrEqual(3);

    await db.destroy();
  }, 120_000);
});
