import { afterAll, describe, expect, it } from 'vitest';
import { EVENT_VERSION } from '@oneagento/contracts';
import type { EngineEvent } from '@oneagento/contracts';
import { EventBus } from '@oneagento/engine';
import { locksConformance, rateLimiterConformance } from '@oneagento/testkit';
import { RedisBusTransport, RedisLocks, RedisRateLimiter, redisAlertSink, redisClient } from '../src/index.ts';
import type { RedisClient } from '../src/index.ts';

const URL_ = process.env.AGENTO_TEST_REDIS;
const run = Math.random().toString(36).slice(2);
const prefix = `t-${run}`;

const clients: RedisClient[] = [];
async function connected(url = URL_ ?? ''): Promise<RedisClient> {
  const c = redisClient(url, () => undefined);
  clients.push(c);
  await c.connect();
  return c;
}
afterAll(async () => {
  for (const c of clients) {
    if (c.isOpen) {
      // Leave nothing behind on the shared server.
      for await (const keys of c.scanIterator({ MATCH: `${prefix}:*`, COUNT: 100 })) if (keys.length) await c.del(keys);
      await c.close();
    } else c.destroy();
  }
});

const event = (sessionId: string, n: number): EngineEvent =>
  ({ v: EVENT_VERSION, id: `evt_${run}_${n}`, seq: n, sessionId, ts: n, type: 'session.closed', payload: {} }) as unknown as EngineEvent;

const until = async (check: () => boolean, ms = 3_000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
};

describe.skipIf(!URL_)('Redis (AGENTO_TEST_REDIS)', () => {
  rateLimiterConformance('redis', async () => new RedisRateLimiter(await connected(), prefix));
  locksConformance('redis', async () => new RedisLocks(await connected(), prefix), { shared: true });

  it('a lock whose key was taken over is marked lost at the next renewal', async () => {
    const c = await connected();
    const locks = new RedisLocks(c, prefix, { ttlMs: 300 });
    const held = await locks.tryAcquire('taken');
    if (!held) throw new Error('not acquired');
    await c.set(`${prefix}:lock:taken`, 'someone-else');
    await until(() => held.lost.aborted);
    expect(String(held.lost.reason)).toMatch(/expired or was taken over/);
    await locks.close();
  });

  it('a lock outlives its holder by the expiry only, and is renewed while held', async () => {
    const a = new RedisLocks(await connected(), prefix, { ttlMs: 300 });
    const b = new RedisLocks(await connected(), prefix, { ttlMs: 300 });
    const held = await a.tryAcquire('renewed');
    await new Promise((r) => setTimeout(r, 700));
    expect(held?.lost.aborted).toBe(false);
    expect(await b.tryAcquire('renewed')).toBeUndefined();
    // A crashed holder: its client goes away without releasing.
    const crashed = await connected();
    const c = new RedisLocks(crashed, prefix, { ttlMs: 300 });
    expect(await c.tryAcquire('crashed')).toBeDefined();
    crashed.destroy();
    expect(await b.tryAcquire('crashed')).toBeUndefined();
    await new Promise((r) => setTimeout(r, 400));
    expect(await b.tryAcquire('crashed')).toBeDefined();
    await a.close();
    await b.close();
  });

  it('events published on one replica reach per-session and remote listeners on another, once', async () => {
    const t1 = new RedisBusTransport(await connected(), await connected(), prefix);
    const t2 = new RedisBusTransport(await connected(), await connected(), prefix);
    await t1.start();
    await t2.start();
    const a = new EventBus();
    const b = new EventBus();
    a.connect(t1);
    const offB = b.connect(t2);
    const onA: EngineEvent[] = [];
    const session: EngineEvent[] = [];
    const remote: EngineEvent[] = [];
    const localOnly: EngineEvent[] = [];
    a.subscribeAll((e) => onA.push(e), { remote: true });
    b.subscribe('s1', (e) => session.push(e));
    b.subscribeAll((e) => remote.push(e), { remote: true });
    b.subscribeAll((e) => localOnly.push(e));
    a.publish(event('s1', 1));
    a.publish(event('s2', 2));
    await until(() => remote.length === 2);
    expect(session.map((e) => e.id)).toEqual([`evt_${run}_1`]);
    expect(localOnly).toEqual([]);
    // The publisher sees its own events once (locally), not again from Redis.
    await new Promise((r) => setTimeout(r, 100));
    expect(onA.map((e) => e.seq)).toEqual([1, 2]);
    // Disconnected: nothing more arrives.
    offB();
    a.publish(event('s1', 3));
    await new Promise((r) => setTimeout(r, 150));
    expect(session).toHaveLength(1);
    expect(b.transportKind()).toBeUndefined();
  });

  it('an alert goes into a stream, or to a channel somebody listens on', async () => {
    const c = await connected();
    const alert = { id: 'ntf_1', userId: 'owner', source: 'schedule', level: 'info' as const, text: 'Call Sam', handover: 'private note', status: 'unread' as const, createdAt: 5 };
    const sink = redisAlertSink(() => c, prefix);
    expect(await sink({}).deliver(alert, '')).toEqual({ ok: true });
    const entry = (await c.xRange(`${prefix}:alerts`, '-', '+'))?.[0];
    expect(entry?.message.id).toBe('ntf_1');
    // What the agent noted for itself stays out.
    expect(JSON.parse(entry?.message.alert ?? '')).toEqual({ id: 'ntf_1', userId: 'owner', level: 'info', text: 'Call Sam', source: 'schedule', createdAt: 5 });

    const live = sink({ channel: `${prefix}:live` });
    expect(await live.deliver(alert, '')).toEqual({ ok: false, error: `nobody listens on the Redis channel '${prefix}:live'` });
    const got: string[] = [];
    await (await connected()).subscribe(`${prefix}:live`, (m) => void got.push(m));
    expect(await live.deliver(alert, '')).toEqual({ ok: true });
    await until(() => got.length === 1);
    expect(() => sink({ channel: 'a', stream: 'b' })).toThrow('not both');
  });

  it('without Redis: limits count in this process, events are dropped and counted, locks fail loudly', async () => {
    const down = redisClient('redis://127.0.0.1:1', () => undefined);
    clients.push(down);
    const failures: unknown[] = [];
    const limiter = new RedisRateLimiter(down, prefix, (e) => failures.push(e));
    expect([await limiter.allow('k', 1, 0), await limiter.allow('k', 1, 1)]).toEqual([true, false]);
    expect(await limiter.blocked('k', 1, 2)).toBe(true);
    expect(failures.length).toBeGreaterThan(0);
    const t = new RedisBusTransport(down, down, prefix);
    t.send(event('s', 1));
    expect(t.dropped).toBe(1);
    await expect(new RedisLocks(down, prefix).tryAcquire('x')).rejects.toThrow();
  });
});
