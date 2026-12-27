import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeClock, testDsn } from '@oneagento/testkit';
import { silentLogger } from '@oneagento/kernel';
import { ConversationStore, JobQueue, migrate, openDb } from '@oneagento/store';
import type { Db, Housekeeper, MediaStore, RetentionSettings } from '@oneagento/store';
import { Housekeeping } from '../src/housekeeping.ts';

const DAY = 86_400_000;
let db: Db;
let clock: FakeClock;
let store: ConversationStore;
let jobs: JobQueue;
let dir: string;
let settings: RetentionSettings;
let erased: string[];
let hk: Housekeeping;

beforeEach(async () => {
  db = openDb({ dsn: testDsn() });
  expect((await migrate(db)).error).toBeUndefined();
  clock = new FakeClock(Date.parse('2026-12-10T08:00:00Z'));
  store = new ConversationStore(db, () => clock.now());
  jobs = new JobQueue(db, clock);
  dir = mkdtempSync(join(tmpdir(), 'agento-hk-'));
  erased = [];
  settings = {
    conversationDays: 0, conversationKinds: ['chat', 'trigger', 'incident'], emptyConversationMinutes: 5, events: { keep: 3, days: 30 },
    inboxDays: 7, jobsDays: 7, notificationsDays: 90, schedulesDays: 90, sweepIntervalMs: 3_600_000,
  };
  const feature: Housekeeper = {
    eraseSession: async (id) => (erased.push(`session:${id}`), 1),
    // Two records the first time; a second pass finds them gone, as a real store would.
    eraseUser: async (id) => (erased.push(`user:${id}`), erased.filter((e) => e === `user:${id}`).length === 1 ? 2 : 0),
    sweep: async () => 4,
  };
  hk = new Housekeeping({
    store, jobs, clock, logger: silentLogger, sessionLogDir: dir, settings: () => settings,
    housekeepers: () => [{ name: 'memory', value: feature }],
    submit: async (id, command) => {
      if (command.t === 'close') await store.updateSession(id, { state: 'closed' });
    },
    idle: async () => undefined, cancel: () => false,
  });
});
afterEach(async () => {
  rmSync(dir, { recursive: true, force: true });
  await db.destroy();
});

const say = (sessionId: string, text: string) => store.appendMessage({ sessionId, role: 'user', parts: [{ type: 'text', text }] });

describe('housekeeping (spec 08 §4.11, architecture 10 §6)', () => {
  it('erases a conversation with its sub-agents, log and what features keep for it', async () => {
    const parent = await store.createSession({ ownerUserId: 'u1', agent: 'a' });
    const child = await store.createSession({ ownerUserId: 'u1', agent: 'a', kind: 'subagent', parentId: parent.id });
    await say(parent.id, 'hello');
    await say(child.id, 'task');
    writeFileSync(join(dir, `${parent.id}.jsonl`), '{}\n');
    const r = await hk.eraseSession(parent);
    expect(r).toEqual({ sessions: 2, files: 0, records: { memory: 2 } });
    expect(erased).toEqual([`session:${child.id}`, `session:${parent.id}`]);
    expect(await store.getSession(parent.id)).toBeUndefined();
    expect(await store.getSession(child.id)).toBeUndefined();
    expect(existsSync(join(dir, `${parent.id}.jsonl`))).toBe(false);
  });

  it('erases everything a user has, and nobody else\'s', async () => {
    const a = await store.createSession({ ownerUserId: 'u1', agent: 'a' });
    await store.createSession({ ownerUserId: 'u1', agent: 'a', kind: 'subagent', parentId: a.id });
    await store.createSession({ ownerUserId: 'u1', agent: 'a' });
    const other = await store.createSession({ ownerUserId: 'u2', agent: 'a' });
    const r = await hk.eraseUser('u1');
    expect(r.sessions).toBe(3);
    expect(r.records.memory).toBe(3 + 2); // three conversations, then the user's own records
    expect(await store.listSessions({ ownerUserId: 'u1' })).toEqual([]);
    expect(await store.getSession(other.id)).toBeDefined();
  });

  it('sweeps: empty conversations, idle ones (by kind), old and excess events, old jobs', async () => {
    const empty = await store.createSession({ ownerUserId: 'u1', agent: 'a' });
    const busy = await store.createSession({ ownerUserId: 'u1', agent: 'a' });
    await say(busy.id, 'hi');
    for (let i = 0; i < 5; i++) await store.appendEvent({ sessionId: busy.id, type: 'session.closed', payload: {} });
    const hb = await store.createSession({ ownerUserId: 'u1', agent: 'a', kind: 'heartbeat' });
    await say(hb.id, 'archive');
    const job = await jobs.enqueue({ kind: 'x', payload: {} });
    await jobs.lease(['x'], 1000, 1);
    await jobs.complete(job);

    // Too soon for the empty one: it may be about to get its first message.
    await clock.advance(60_000);
    // …but excess events go at once (the conversation keeps its newest 3).
    expect(await hk.sweep()).toMatchObject({ emptySessions: 0, events: 2 });
    await clock.advance(5 * 60_000);
    const first = await hk.sweep();
    expect(first).toMatchObject({ emptySessions: 1, idleSessions: 0, events: 0, records: { memory: 4 } });
    expect(await store.getSession(empty.id)).toBeUndefined();
    expect((await store.eventsSince(busy.id, 0)).events).toHaveLength(3);

    // Conversation retention erases idle chats, not the kinds it does not cover.
    settings.conversationDays = 30;
    await clock.advance(31 * DAY);
    const later = await hk.sweep();
    expect(later).toMatchObject({ idleSessions: 1, jobs: 1 });
    expect(await store.getSession(busy.id)).toBeUndefined();
    expect(await store.getSession(hb.id)).toBeDefined();
  });
});

describe('the empty-conversation sweep erases like a delete (P8-04 spec 09 D4)', () => {
  it('removes the files, log and feature records of a conversation that never got a message', async () => {
    const removed: string[] = [];
    const media = { removeForSession: async (id: string) => (removed.push(id), 1), removeForUser: async () => 0 } as unknown as MediaStore;
    const sweeper = new Housekeeping({
      store, jobs, clock, logger: silentLogger, sessionLogDir: dir, settings: () => settings, media: () => media,
      housekeepers: () => [{ name: 'memory', value: { eraseSession: async (id) => (erased.push(`session:${id}`), 1) } }],
      submit: async () => undefined, idle: async () => undefined, cancel: () => false,
    });
    const empty = await store.createSession({ ownerUserId: 'u1', agent: 'a' });
    const used = await store.createSession({ ownerUserId: 'u1', agent: 'a' });
    await say(used.id, 'hi');
    writeFileSync(join(dir, `${empty.id}.jsonl`), '{}\n');
    await clock.advance(6 * 60_000);
    expect(await sweeper.sweep()).toMatchObject({ emptySessions: 1 });
    expect(removed).toEqual([empty.id]);
    expect(erased).toEqual([`session:${empty.id}`]);
    expect(existsSync(join(dir, `${empty.id}.jsonl`))).toBe(false);
    expect(await store.getSession(empty.id)).toBeUndefined();
    expect(await store.getSession(used.id)).toBeDefined();
  });
});
