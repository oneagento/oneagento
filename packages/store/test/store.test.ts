import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'kysely';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeClock, testDsn, testingPostgres } from '@oneagento/testkit';
import { newId } from '@oneagento/contracts';
import {
  BlobKeyError, DbOverlayStore, JobQueue, LocalBlobStore, ModelLimitsRepo, SecurityEventsRepo, UnsupportedDsnError, UsersRepo, dialectOf, migrate, openDb, withTablePrefix,
} from '../src/index.ts';
import type { Db } from '../src/index.ts';

let db: Db;
let clock: FakeClock;

beforeEach(async () => {
  db = openDb({ dsn: testDsn() });
  clock = new FakeClock(1_000_000);
  expect((await migrate(db)).error).toBeUndefined();
});
afterEach(async () => {
  await db.destroy();
});

describe('database', () => {
  it('migrations are idempotent and plugins can add their own', async () => {
    expect((await migrate(db)).applied).toEqual([]);
    const report = await migrate(db, {
      'plugin_demo_0001': { up: async (d) => void (await d.schema.createTable('demo').addColumn('id', 'text').execute()) },
    });
    expect(report).toMatchObject({ applied: ['plugin_demo_0001'], error: undefined });
  });

  it('a failing migration is reported, not thrown', async () => {
    const report = await migrate(db, { 'plugin_bad_0001': { up: async () => { throw new Error('nope'); } } });
    expect(report.error).toContain('nope');
  });

  it('persists to a file and reopens', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agento-db-'));
    const a = openDb({ dsn: 'sqlite:./data/agento.db', baseDir: dir });
    await migrate(a);
    await new UsersRepo(a).ensure('owner', 'Owner');
    await a.destroy();
    const b = openDb({ dsn: 'sqlite:./data/agento.db', baseDir: dir });
    expect(await new UsersRepo(b).exists('owner')).toBe(true);
    await b.destroy();
  });

  it('refuses unsupported DSNs with a clear message that never shows the password', () => {
    expect(() => openDb({ dsn: 'mysql://user:pw@host/db' })).toThrow(UnsupportedDsnError);
    expect(() => openDb({ dsn: 'mysql://user:pw@host/db' })).not.toThrow(/pw/);
    expect(() => openDb({ dsn: 'postgres://user@host/db?schema=Bad-Name' })).toThrow(/schema 'Bad-Name'/);
  });

  it('storage.prefix gives an agent tables of its own in a shared Postgres', async () => {
    expect(withTablePrefix('postgres://u:p%40w@host/db?sslmode=require', 'shop')).toBe('postgres://u:p%40w@host/db?sslmode=require&schema=shop');
    expect(withTablePrefix('postgres://u@host/db', '')).toBe('postgres://u@host/db');
    expect(withTablePrefix('sqlite:./a.db', 'shop')).toBe('sqlite:./a.db');
    expect(() => withTablePrefix('postgres://u:pw@host/db?schema=salon', 'shop')).toThrow(/'shop'.*'salon'/);
  });

  it.skipIf(!testingPostgres())('uses a schema an administrator made, and says so when it may not make one', async () => {
    const name = `t_${process.env.AGENTO_TEST_RUN ?? 'x'}_${randomBytes(4).toString('hex')}`;
    const as = new URL(process.env.AGENTO_TEST_PG as string);
    Object.assign(as, { username: name, password: 'pw' });
    await sql.raw(`CREATE ROLE ${name} LOGIN PASSWORD 'pw'`).execute(db);
    const guest = async () => {
      const own = openDb({ dsn: withTablePrefix(as.toString(), name) });
      const { error } = await migrate(own).catch((err: unknown) => ({ error: String(err) }));
      await own.destroy();
      return error;
    };
    try {
      expect(await guest()).toContain(`CREATE SCHEMA ${name} AUTHORIZATION`);
      await sql.raw(`CREATE SCHEMA ${name} AUTHORIZATION ${name}`).execute(db);
      expect(await guest()).toBeUndefined();
    } finally {
      await sql.raw(`DROP SCHEMA IF EXISTS ${name} CASCADE`).execute(db);
      await sql.raw(`DROP ROLE ${name}`).execute(db);
    }
  });

  it('opens Postgres lazily, so a bad postgres:// DSN fails at the first query, not at open', async () => {
    const db = openDb({ dsn: 'postgres://user:pw@127.0.0.1:1/db' });
    expect(dialectOf(db)).toBe('postgres');
    await expect(db.selectFrom('users').select('id').execute()).rejects.toThrow();
    await db.destroy();
  });
});

describe('users and identities', () => {
  // TST-0740
  it('links platform identities to users; erasing a user cascades', async () => {
    const users = new UsersRepo(db, () => clock.now());
    await users.linkIdentity('telegram', '12345', 'alice');
    await users.linkIdentity('discord', 'a#1', 'alice');
    expect(await users.resolveIdentity('telegram', '12345')).toBe('alice');
    expect(await users.resolveIdentity('telegram', 'unknown')).toBeUndefined();
    await users.linkIdentity('telegram', '12345', 'bob');
    expect(await users.resolveIdentity('telegram', '12345')).toBe('bob');
    expect(await users.identitiesOf('alice')).toEqual([{ surface: 'discord', platformRef: 'a#1' }]);
    expect(await users.erase('alice')).toBe(true);
    expect(await users.resolveIdentity('discord', 'a#1')).toBeUndefined();
  });
});

describe('JobQueue', () => {
  const queue = () => new JobQueue(db, clock);

  it('leases due jobs in time order and not before they are due', async () => {
    const q = queue();
    await q.enqueue({ kind: 'schedule', payload: { n: 2 }, runAt: clock.now() + 2000 });
    await q.enqueue({ kind: 'schedule', payload: { n: 1 }, runAt: clock.now() + 1000 });
    expect(await q.lease(['schedule'], 30_000)).toEqual([]);
    await clock.advance(1500);
    const [job] = await q.lease<{ n: number }>(['schedule'], 30_000, 5);
    expect(job?.payload).toEqual({ n: 1 });
    expect(job?.attempts).toBe(1);
    expect(await q.lease(['schedule'], 30_000)).toEqual([]);
  });

  it('a leased job is not handed out twice, but comes back after the lease expires (at-least-once)', async () => {
    const q = queue();
    const id = await q.enqueue({ kind: 'heartbeat', payload: null });
    expect((await q.lease(['heartbeat'], 10_000))[0]?.id).toBe(id);
    expect(await q.lease(['heartbeat'], 10_000)).toEqual([]);
    await clock.advance(10_001);
    const again = await q.lease(['heartbeat'], 10_000);
    expect(again[0]?.id).toBe(id);
    expect(again[0]?.attempts).toBe(2);
  });

  it('retries a failed job after the delay and marks it dead when attempts run out', async () => {
    const q = queue();
    const id = await q.enqueue({ kind: 'webhook', payload: null, maxAttempts: 2 });
    await q.lease(['webhook'], 1000);
    expect(await q.fail(id, 'timeout', 5000)).toBe('pending');
    expect(await q.lease(['webhook'], 1000)).toEqual([]);
    await clock.advance(5000);
    await q.lease(['webhook'], 1000);
    expect(await q.fail(id, 'timeout again', 5000)).toBe('dead');
    expect((await q.get(id))?.lastError).toBe('timeout again');
  });

  it('a crashed worker cannot loop forever: expired leases stop at max attempts', async () => {
    const q = queue();
    const id = await q.enqueue({ kind: 'k', payload: null, maxAttempts: 1 });
    await q.lease(['k'], 100);
    await clock.advance(200);
    expect(await q.lease(['k'], 100)).toEqual([]);
    expect((await q.get(id))?.status).toBe('dead');
  });

  it('idempotency key: one live job per key, a new one allowed after completion', async () => {
    const q = queue();
    const a = await q.enqueue({ kind: 'schedule', payload: 1, key: 'daily-report' });
    const b = await q.enqueue({ kind: 'schedule', payload: 2, key: 'daily-report' });
    expect(b).toBe(a);
    await q.lease(['schedule'], 1000);
    await q.complete(a);
    const c = await q.enqueue({ kind: 'schedule', payload: 3, key: 'daily-report' });
    expect(c).not.toBe(a);
  });

  it('cancel, heartbeat and prune', async () => {
    const q = queue();
    const a = await q.enqueue({ kind: 'k', payload: null });
    const b = await q.enqueue({ kind: 'k', payload: null, runAt: clock.now() + 10 });
    expect(await q.cancel(b)).toBe(true);
    expect(await q.cancel(b)).toBe(false);
    await q.lease(['k'], 1000);
    await q.heartbeat(a, 60_000);
    await clock.advance(5000);
    expect(await q.lease(['k'], 1000)).toEqual([]);
    await q.complete(a);
    await clock.advance(1000);
    expect(await q.prune(clock.now())).toBe(2);
    expect(await q.list()).toEqual([]);
  });
});

describe('DbOverlayStore', () => {
  const change = (path: string, value: unknown, createdAt = 1) => ({ path, value, baseline: undefined, actor: { kind: 'operator' as const, id: 'o' }, reason: undefined, createdAt });

  it('copies of the agent take over what the others changed', async () => {
    const [a, b] = [new DbOverlayStore(db, undefined, { shared: true }), new DbOverlayStore(db, undefined, { shared: true })];
    await Promise.all([a.init(), b.init()]);
    a.put(change('logging.level', 'debug'));
    a.put(change('models', [{ id: 'm', temperature: 0.5 }]));
    expect(await a.refresh()).toBe(false);
    await a.flush();
    expect(await b.refresh()).toBe(true);
    expect(b.list()).toEqual(a.list());
    expect(await b.refresh()).toBe(false);
    b.delete('models');
    await b.flush();
    expect(await a.refresh()).toBe(true);
    expect(a.list().map((e) => e.path)).toEqual(['logging.level']);
    // Alone (SQLite) nobody else writes, and nothing is asked.
    const alone = new DbOverlayStore(db);
    await alone.init();
    b.clear();
    await b.flush();
    expect(await alone.refresh()).toBe(false);
  });

  it('a read never takes back a change made here meanwhile', async () => {
    const [a, b] = [new DbOverlayStore(db, undefined, { shared: true }), new DbOverlayStore(db, undefined, { shared: true })];
    b.put(change('x', 1));
    await b.flush();
    const reading = a.refresh();
    a.put(change('y', 2, 2));
    expect(await reading).toBe(false);
    expect(a.list().map((e) => e.path)).toEqual(['y']);
    expect(await a.refresh()).toBe(true);
    expect(a.list().map((e) => e.path)).toEqual(['x', 'y']);
  });

  it('a change that could not be stored is kept and stored later', async () => {
    const errors: unknown[] = [];
    const a = new DbOverlayStore(db, (e) => errors.push(e), { shared: true });
    await sql`ALTER TABLE config_overrides RENAME TO away`.execute(db);
    a.put(change('x', 1));
    await a.flush();
    await expect(a.refresh()).rejects.toThrow();
    expect([errors.length, a.list().length]).toEqual([1, 1]);
    await sql`ALTER TABLE away RENAME TO config_overrides`.execute(db);
    await a.refresh();
    const b = new DbOverlayStore(db);
    await b.init();
    expect(b.list()).toMatchObject([{ path: 'x', value: 1 }]);
  });

  it('keeps runtime config changes across restarts, including an unset baseline', async () => {
    const store = new DbOverlayStore(db);
    await store.init();
    const actor = { kind: 'operator' as const, id: 'op' };
    store.put({ path: 'agent.name', value: 'renamed', baseline: 'base', actor, createdAt: 1 });
    store.put({ path: 'models[primary].temperature', value: 0.5, baseline: undefined, actor, reason: 'tuning', createdAt: 2 });
    store.put({ path: 'agent.name', value: 'renamed-again', baseline: 'base', actor, createdAt: 3 });
    expect(store.delete('nope')).toBe(false);
    await store.flush();

    const reopened = new DbOverlayStore(db);
    await reopened.init();
    expect(reopened.list()).toEqual([
      { path: 'models[primary].temperature', value: 0.5, baseline: undefined, actor, reason: 'tuning', createdAt: 2 },
      { path: 'agent.name', value: 'renamed-again', baseline: 'base', actor, reason: undefined, createdAt: 3 },
    ]);
    reopened.clear();
    await reopened.flush();
    const empty = new DbOverlayStore(db);
    await empty.init();
    expect(empty.list()).toEqual([]);
  });
});

describe('security events', () => {
  it('appends and lists newest first with filters', async () => {
    const events = new SecurityEventsRepo(db, () => clock.now());
    await events.append('auth.failed', { surface: 'web' });
    await clock.advance(10);
    await events.append('config.changed', { path: 'agent.name' }, 'op');
    expect((await events.list()).map((e) => e.kind)).toEqual(['config.changed', 'auth.failed']);
    expect(await events.list({ kind: 'auth.failed' })).toHaveLength(1);
    expect((await events.list({ since: clock.now() }))[0]?.principalId).toBe('op');
  });
});

describe('LocalBlobStore', () => {
  it('stores, reads and deletes bytes with a checksum', async () => {
    const blobs = new LocalBlobStore(mkdtempSync(join(tmpdir(), 'agento-blob-')));
    const info = await blobs.put('sess1/img.png', new TextEncoder().encode('hello'));
    expect(info).toMatchObject({ size: 5, sha256: '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824' });
    expect(new TextDecoder().decode(await blobs.get('sess1/img.png'))).toBe('hello');
    expect(await blobs.stat('sess1/img.png')).toEqual({ size: 5 });
    expect(await blobs.delete('sess1/img.png')).toBe(true);
    expect(await blobs.get('sess1/img.png')).toBeUndefined();
    expect(await blobs.delete('sess1/img.png')).toBe(false);
  });

  it('refuses keys that could escape the storage root', async () => {
    const blobs = new LocalBlobStore(mkdtempSync(join(tmpdir(), 'agento-blob-')));
    for (const key of ['../etc/passwd', '/etc/passwd', 'a/../../b', 'a//b', '', '.hidden', 'a\\b']) {
      await expect(blobs.put(key, new Uint8Array())).rejects.toThrow(BlobKeyError);
    }
  });
});

describe('newId', () => {
  it('sorts in creation order, even within one millisecond', () => {
    const ids = [newId('msg', 5), newId('msg', 5), newId('msg', 5), newId('msg', 6)];
    expect([...ids].sort()).toEqual(ids);
    expect(new Set(ids).size).toBe(4);
  });
});

describe('media store', () => {
  // TST-0745 TST-0726 TST-0727
  it('stores bytes under their id, keeps the given name as metadata only, and lists by owner', async () => {
    const { MediaStore, LocalBlobStore, cleanFilename, guessMime, kindOf, migrate: mig, openDb: open } = await import('../src/index.ts');
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const db = open({ dsn: testDsn() });
    await mig(db);
    const dir = mkdtempSync(join(tmpdir(), 'agento-media-'));
    const media = new MediaStore(db, new LocalBlobStore(dir), () => 1000);
    const item = await media.put({ data: new TextEncoder().encode('hello'), filename: '../../etc/pass"wd.txt', ownerUserId: 'u1', direction: 'outbound' });
    expect(item).toMatchObject({ filename: 'pass_wd.txt', mime: 'text/plain', kind: 'file', size: 5, ownerUserId: 'u1' });
    expect(new TextDecoder().decode(await media.bytes(item.id))).toBe('hello');
    expect(await media.get('nope')).toBeUndefined();
    expect(cleanFilename('')).toBe('file');
    expect(guessMime('a.PNG')).toBe('image/png');
    expect(kindOf('audio/ogg')).toBe('audio');
    expect(await media.localPath(item.id)).toBe(join(dir, `${item.id}.txt`));
    expect(await media.localPath('nope')).toBeUndefined();
    expect(MediaStore.part(item)).toEqual({ type: 'media', mediaId: item.id, mime: 'text/plain', kind: 'file', filename: 'pass_wd.txt', size: 5 });
    await db.destroy();
  });
});

describe('media of one conversation', () => {
  // TST-0725 TST-0731 TST-0732
  it('is kept with its owner and conversation, and listed for that owner only', async () => {
    const { MediaStore, ConversationStore } = await import('../src/index.ts');
    const media = new MediaStore(db, new LocalBlobStore(mkdtempSync(join(tmpdir(), 'agento-media-'))), () => clock.now());
    const session = await new ConversationStore(db, () => clock.now()).createSession({ ownerUserId: 'alice', agent: 'assistant', kind: 'chat' });
    const item = await media.put({ data: new TextEncoder().encode('x'), filename: 'a.png', ownerUserId: 'alice', sessionId: session.id, direction: 'outbound' });
    expect(await media.get(item.id)).toMatchObject({ ownerUserId: 'alice', sessionId: session.id, kind: 'image', mime: 'image/png', size: 1 });
    expect((await media.forSession(session.id, 'alice')).map((m) => m.id)).toEqual([item.id]);
    expect(await media.forSession(session.id, 'bob')).toEqual([]);
  });
});

describe('media retention (#5)', () => {
  it('prunes old files and removes a conversation\'s files with their bytes', async () => {
    const { MediaStore, ConversationStore } = await import('../src/index.ts');
    const blobs = new LocalBlobStore(mkdtempSync(join(tmpdir(), 'agento-media-')));
    const media = new MediaStore(db, blobs, () => clock.now());
    const conversations = new ConversationStore(db, () => clock.now());
    const session = await conversations.createSession({ ownerUserId: 'owner', agent: 'assistant', kind: 'chat' });
    const old = await media.put({ data: new TextEncoder().encode('old'), filename: 'old.txt', ownerUserId: 'owner', direction: 'inbound' });
    clock.advance(10 * 86_400_000);
    const recent = await media.put({ data: new TextEncoder().encode('new'), filename: 'new.txt', ownerUserId: 'owner', direction: 'inbound' });
    const attached = await media.put({ data: new TextEncoder().encode('chat'), filename: 'chat.txt', ownerUserId: 'owner', sessionId: session.id, direction: 'outbound' });

    expect(await media.prune(clock.now() - 5 * 86_400_000)).toBe(1);
    expect(await media.get(old.id)).toBeUndefined();
    expect(await blobs.get(`${old.id}.txt`)).toBeUndefined();
    expect(await media.bytes(recent.id)).toBeDefined();

    expect(await media.removeForSession(session.id)).toBe(1);
    expect(await media.get(attached.id)).toBeUndefined();
    expect(await blobs.get(`${attached.id}.txt`)).toBeUndefined();
    expect(await media.get(recent.id)).toBeDefined();
  });
});

describe('model limits', () => {
  // TST-0390
  it('round-trips learned and discovered windows keyed by (key, kind), and forgets them by key or entry', async () => {
    const repo = new ModelLimitsRepo(db);
    await repo.save({ key: 'openrouter|x/y|', kind: 'learned', entryId: 'main', maxInputTokens: 60_000, detail: 'context overflow', observedAt: 1000 });
    await repo.save({ key: 'openrouter|x/y|', kind: 'discovered', entryId: 'main', maxInputTokens: 128_000, maxOutputTokens: 8000, limitIncludesOutput: true, detail: 'openrouter /models', observedAt: 2000 });
    await repo.save({ key: 'anthropic|claude|', kind: 'discovered', entryId: 'alt', maxInputTokens: 200_000, limitIncludesOutput: false, detail: 'anthropic /models', observedAt: 3000 });
    // Same (key, kind): replaced, not added.
    await repo.save({ key: 'openrouter|x/y|', kind: 'learned', entryId: 'main', maxInputTokens: 50_000, detail: 'context overflow', observedAt: 4000 });
    const rows = (await repo.load()).sort((a, b) => a.observedAt - b.observedAt);
    expect(rows).toEqual([
      { key: 'openrouter|x/y|', kind: 'discovered', entryId: 'main', maxInputTokens: 128_000, maxOutputTokens: 8000, limitIncludesOutput: true, detail: 'openrouter /models', observedAt: 2000 },
      { key: 'anthropic|claude|', kind: 'discovered', entryId: 'alt', maxInputTokens: 200_000, limitIncludesOutput: false, detail: 'anthropic /models', observedAt: 3000 },
      { key: 'openrouter|x/y|', kind: 'learned', entryId: 'main', maxInputTokens: 50_000, detail: 'context overflow', observedAt: 4000 },
    ]);
    expect(rows[2]).not.toHaveProperty('limitIncludesOutput');
    expect(await repo.delete({})).toBe(0);
    expect(await repo.delete({ key: 'openrouter|x/y|' })).toBe(2);
    expect(await repo.delete({ entryId: 'alt' })).toBe(1);
    expect(await repo.load()).toEqual([]);
  });
});

describe('persistence guarantees (P8-04 spec 09 D2 D3 D10, ISS-101)', () => {
  it('a file database runs WAL, synchronous NORMAL, a 5 s busy timeout and foreign keys, on one connection', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agento-pragma-'));
    const file = openDb({ dsn: 'sqlite:./data/agento.db', baseDir: dir });
    const pragma = async (name: string) => Object.values((await sql.raw(`PRAGMA ${name}`).execute(file)).rows[0] as Record<string, unknown>)[0];
    expect(await pragma('journal_mode')).toBe('wal');
    expect(await pragma('synchronous')).toBe(1); // NORMAL
    expect(await pragma('busy_timeout')).toBe(5000);
    expect(await pragma('foreign_keys')).toBe(1);
    // One long-lived connection: a temp table made by one query is seen by the next (a new connection would not see it).
    await sql`CREATE TEMP TABLE probe (x integer)`.execute(file);
    await sql`INSERT INTO probe VALUES (1)`.execute(file);
    expect((await sql`SELECT count(*) AS n FROM probe`.execute(file)).rows).toEqual([{ n: 1 }]);
    await file.destroy();
  });

  it('an older database upgrades to the latest schema with its data intact', async () => {
    const old = openDb({ dsn: testDsn() });
    expect((await migrate(old, {}, { upTo: '0012_vectors' })).error).toBeUndefined();
    // Rows as a 0012-era instance wrote them (no surface, no FTS index, no inbox outcome).
    await old.insertInto('users').values({ id: 'owner', display_name: 'Owner', created_at: 1 }).execute();
    await old.insertInto('sessions').values({ id: 'ses_old', owner_user_id: 'owner', tenant_id: null, agent: 'assistant', kind: 'chat', parent_id: null, visibility: 'private', state: 'idle', model_override: null, title: 'Old chat', created_at: 1, last_active_at: 2 } as never).execute();
    await old.insertInto('messages').values({ id: 'msg_old', session_id: 'ses_old', turn_id: null, seq: 1, role: 'user', parts: JSON.stringify([{ type: 'text', text: 'the heron nests by the lake' }]), author: null, meta: '{}', created_at: 2 } as never).execute();
    await old.insertInto('inbox').values({ id: 'inb_old', session_id: 'ses_old', command: '{"t":"close"}', idempotency_key: null, received_at: 2, processed_at: 3 } as never).execute();

    const report = await migrate(old);
    expect(report.error).toBeUndefined();
    expect(report.applied[0]).toBe('0013_messages_fts');
    // Every later migration ran (not pinned to the newest name, so adding one does not break this).
    expect(report.applied).toEqual(expect.arrayContaining(['0027_session_leases', '0028_usage_ledger', '0029_fast_erase']));
    const { ConversationStore } = await import('../src/index.ts');
    const store = new ConversationStore(old, () => 10);
    expect(await store.getSession('ses_old')).toMatchObject({ id: 'ses_old', ownerUserId: 'owner', title: 'Old chat', state: 'idle' });
    expect((await store.loadMessages('ses_old')).map((m) => m.parts)).toEqual([[{ type: 'text', text: 'the heron nests by the lake' }]]);
    // A later migration's backfill reached the old rows: the archive finds the old message.
    expect((await store.searchMessages('owner', 'heron')).map((h) => h.messageId)).toEqual(['msg_old']);
    // And the upgraded database takes new writes.
    await store.appendMessage({ sessionId: 'ses_old', role: 'assistant', parts: [{ type: 'text', text: 'herons are patient' }] });
    expect(await store.loadMessages('ses_old')).toHaveLength(2);
    expect((await migrate(old)).applied).toEqual([]);
    await old.destroy();
  });

  it('keeps the search in step through edits, erasure and VACUUM, and erasing reads no table from end to end (0029)', async () => {
    const at = openDb({ dsn: testDsn() });
    // Messages from before the upgrade are found, and can be removed, like new ones.
    expect((await migrate(at, {}, { upTo: '0028_usage_ledger' })).error).toBeUndefined();
    const { ConversationStore } = await import('../src/index.ts');
    const store = new ConversationStore(at, () => 10);
    const a = await store.createSession({ ownerUserId: 'owner', agent: 'assistant', kind: 'chat' });
    const b = await store.createSession({ ownerUserId: 'owner', agent: 'assistant', kind: 'chat' });
    const say = (sessionId: string, text: string) => store.appendMessage({ sessionId, role: 'user', parts: [{ type: 'text', text }], author: { kind: 'human' } });
    await say(a.id, 'early heron');
    await say(b.id, 'early lake');
    expect((await migrate(at, {}, { upTo: '0029_fast_erase' })).applied).toEqual(['0029_fast_erase']);
    const late = await say(a.id, 'late heron');
    await say(b.id, 'late lake');
    const found = async (q: string) => (await store.searchMessages('owner', q)).map((h) => h.sessionId).sort();
    expect(await found('heron')).toEqual([a.id, a.id].sort());
    await at.updateTable('messages').set({ parts: JSON.stringify([{ type: 'text', text: 'late otter' }]) }).where('id', '=', late.id).execute();
    expect([await found('otter'), await found('heron')]).toEqual([[a.id], [a.id]]);
    if (!testDsn().startsWith('postgres')) await sql`VACUUM`.execute(at);
    await store.deleteSession(a.id);
    expect([await found('heron'), await found('otter'), (await found('lake')).length]).toEqual([[], [], 2]);
    if (!testDsn().startsWith('postgres')) {
      const left = await sql<{ n: number }>`SELECT (SELECT count(*) FROM messages_fts) + (SELECT count(*) FROM messages_fts_rows) AS n`.execute(at);
      expect(left.rows[0]?.n).toBe(4);
      // The database's own plan for an erase, cascades included, looks everything up and scans nothing.
      const plan = (await sql<{ detail: string }>`EXPLAIN QUERY PLAN DELETE FROM sessions WHERE id = 'x'`.execute(at)).rows.map((r) => r.detail);
      expect(plan.length).toBeGreaterThan(8);
      expect(plan.filter((d) => d.startsWith('SCAN'))).toEqual([]);
      expect((await sql<{ detail: string }>`EXPLAIN QUERY PLAN DELETE FROM messages WHERE id = 'x'`.execute(at)).rows.filter((r) => r.detail.startsWith('SCAN'))).toEqual([]);
    }
    await at.destroy();
  });

  it('refuses a received file past the user\'s quota; files the agent sends are not refused but count', async () => {
    const { MediaQuotaError, MediaStore } = await import('../src/index.ts');
    let quota = 10;
    const media = new MediaStore(db, new LocalBlobStore(mkdtempSync(join(tmpdir(), 'agento-quota-'))), () => clock.now(), () => quota);
    const bytes = (n: number) => new Uint8Array(n);
    await media.put({ data: bytes(6), filename: 'a.txt', ownerUserId: 'u1', direction: 'inbound' });
    await expect(media.put({ data: bytes(5), filename: 'b.txt', ownerUserId: 'u1', direction: 'inbound' })).rejects.toBeInstanceOf(MediaQuotaError);
    await media.put({ data: bytes(4), filename: 'c.txt', ownerUserId: 'u1', direction: 'inbound' }); // exactly the quota
    await media.put({ data: bytes(5), filename: 'out.txt', ownerUserId: 'u1', direction: 'outbound' });
    expect(await media.usedBytes('u1')).toBe(15);
    await expect(media.put({ data: bytes(1), filename: 'd.txt', ownerUserId: 'u1', direction: 'inbound' })).rejects.toThrow(/media\.quota_mb_per_user/);
    // Per user: someone else still has room. Read live: 0 lifts it.
    await media.put({ data: bytes(10), filename: 'e.txt', ownerUserId: 'u2', direction: 'inbound' });
    quota = 0;
    await media.put({ data: bytes(100), filename: 'f.txt', ownerUserId: 'u1', direction: 'inbound' });
  });
});
