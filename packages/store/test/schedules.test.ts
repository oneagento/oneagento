import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { JobQueue, SchedulesRepo, migrate, openDb } from '../src/index.ts';
import type { Db, NewSchedule } from '../src/index.ts';
import { testDsn } from '@oneagento/testkit';

let db: Db;
let now = 1_000_000;
let repo: SchedulesRepo;

const base: NewSchedule = {
  ownerUserId: 'u1', description: 'water the plants', notes: '', rule: '', timezone: 'UTC', firstFireAt: 2_000_000, nextFireAt: 2_000_000,
  target: 'new_session', catchUp: 'latest', runAs: { userId: 'u1', role: 'member', memoryMode: 'private', trust: 'trusted' }, createdBy: 'agent',
};

beforeEach(async () => {
  now = 1_000_000; // tests move the clock; each starts from the same time, in any order (ISS-091)
  db = openDb({ dsn: testDsn() });
  expect((await migrate(db)).error).toBeUndefined();
  repo = new SchedulesRepo(db, () => now);
});
afterEach(async () => {
  await db.destroy();
});

describe('schedules (spec 15 §4.8)', () => {
  it('fires an occurrence once, however many pollers try (NTF-102)', async () => {
    const s = await repo.create(base);
    expect(await repo.due(1_999_999)).toEqual([]);
    expect((await repo.due(2_000_000)).map((x) => x.id)).toEqual([s.id]);
    const [a, b] = await Promise.all([repo.advance(s.id, 2_000_000, undefined, 2_000_000), repo.advance(s.id, 2_000_000, undefined, 2_000_000)]);
    expect([a, b].filter(Boolean)).toHaveLength(1);
    const fired = await repo.get(s.id);
    expect(fired).toMatchObject({ status: 'fired', fireCount: 1, lastFiredAt: 2_000_000 });
    expect(fired?.nextFireAt).toBeUndefined();
    expect(await repo.due(9_999_999)).toEqual([]);
  });

  it('claims an occurrence and queues its run together, or neither (G5: nothing lost in a crash)', async () => {
    const s = await repo.create(base);
    const jobs = new JobQueue(db, { now: () => now });
    const run = { kind: 'schedule.fire', payload: { scheduleId: s.id, fireAt: 2_000_000 }, key: `sched:${s.id}:2000000` };
    // The run cannot be written: the claim is rolled back, so the next poll tries again.
    await expect(repo.fire(s.id, 2_000_000, undefined, 2_000_000, { ...run, kind: null as unknown as string })).rejects.toThrow();
    expect(await repo.get(s.id)).toMatchObject({ status: 'pending', nextFireAt: 2_000_000, fireCount: 0 });
    expect(await repo.fire(s.id, 2_000_000, undefined, 2_000_000, run)).toBe(true);
    expect(await repo.fire(s.id, 2_000_000, undefined, 2_000_000, run)).toBe(false);
    now = 2_000_000;
    expect((await jobs.lease(['schedule.fire'], 1000, 10)).map((j) => j.key)).toEqual([run.key]);
  });

  it('a recurring schedule stays pending and moves on', async () => {
    const s = await repo.create({ ...base, rule: 'interval:3600' });
    expect(await repo.advance(s.id, 2_000_000, 5_600_000, 2_000_000)).toBe(true);
    expect(await repo.get(s.id)).toMatchObject({ status: 'pending', nextFireAt: 5_600_000, fireCount: 1 });
    expect(await repo.advance(s.id, 2_000_000, 9_200_000, 2_000_000)).toBe(false); // stale expectation
  });

  it('done: a fired one-time schedule finishes, a series only records when', async () => {
    const once = await repo.create(base);
    const series = await repo.create({ ...base, rule: 'interval:3600' });
    await repo.advance(once.id, 2_000_000, undefined, 2_000_000);
    now = 2_100_000;
    expect(await repo.markDone(once.id)).toMatchObject({ status: 'done', lastDoneAt: 2_100_000 });
    expect(await repo.markDone(series.id)).toMatchObject({ status: 'pending', lastDoneAt: 2_100_000 });
  });

  it('TST-1120: a schedule paused after the due list was read is not fired', async () => {
    const s = await repo.create(base);
    const due = await repo.due(2_000_000);
    expect(due.map((x) => x.id)).toEqual([s.id]);
    expect(await repo.setStatus(s.id, 'paused', ['pending'])).toBe(true);
    expect(await repo.advance(s.id, 2_000_000, undefined, 2_000_000)).toBe(false);
    expect(await repo.get(s.id)).toMatchObject({ status: 'paused', fireCount: 0 });
  });

  it('TST-1119 status changes are compare-and-set; edits only while pending (NTF-101)', async () => {
    const s = await repo.create(base);
    expect(await repo.setStatus(s.id, 'paused', ['pending'])).toBe(true);
    expect(await repo.setStatus(s.id, 'paused', ['pending'])).toBe(false);
    expect(await repo.update(s.id, { description: 'x' })).toBe(false);
    expect(await repo.due(9_999_999)).toEqual([]); // paused does not fire
    expect(await repo.setStatus(s.id, 'pending', ['paused'], { nextFireAt: 3_000_000 })).toBe(true);
    expect(await repo.update(s.id, { description: 'feed the cat' })).toBe(true);
    expect(await repo.get(s.id)).toMatchObject({ description: 'feed the cat', nextFireAt: 3_000_000 });
    expect(await repo.update(s.id, {})).toBe(false);
  });

  it('lists by owner, conversation and state; config ids are unique; erasure removes a user\'s', async () => {
    const a = await repo.create({ ...base, sessionId: 's1' });
    await repo.create({ ...base, ownerUserId: 'u2', runAs: { ...base.runAs, userId: 'u2' } });
    const c = await repo.create({ ...base, createdBy: 'config', configId: 'daily-report', rule: 'daily:09:00' });
    await repo.setStatus(c.id, 'cancelled', ['pending']);
    expect((await repo.list({ ownerUserId: 'u1' })).map((s) => s.id).sort()).toEqual([a.id, c.id].sort());
    expect((await repo.list({ sessionId: 's1' })).map((s) => s.id)).toEqual([a.id]);
    expect((await repo.list({ ownerUserId: 'u1', status: 'active' })).map((s) => s.id)).toEqual([a.id]);
    expect((await repo.byConfigId('daily-report'))?.id).toBe(c.id);
    await expect(repo.create({ ...base, configId: 'daily-report' })).rejects.toThrow();
    expect(await repo.deleteForUser('u1')).toBe(2);
    expect(await repo.list()).toHaveLength(1);
  });
});
