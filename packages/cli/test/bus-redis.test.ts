import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { EVENT_VERSION } from '@oneagento/contracts';
import type { EngineEvent } from '@oneagento/contracts';
import { BUS_TRANSPORT, EVENT_BUS } from '@oneagento/engine';
import { LOCKS, RATE_LIMITER } from '@oneagento/kernel';
import { testDsn, testingPostgres } from '@oneagento/testkit';
import { createClient } from '@redis/client';
import { createApp } from '../src/index.ts';
import type { App } from '../src/index.ts';

const REDIS = process.env.AGENTO_TEST_REDIS;
const prefix = `t-app-${Math.random().toString(36).slice(2)}`;

const apps: App[] = [];
async function replica(yaml: string): Promise<App> {
  const root = mkdtempSync(join(tmpdir(), 'agento-replica-'));
  writeFileSync(join(root, 'agento.yaml'), yaml);
  const app = await createApp({ root, mode: 'desktop', env: {}, listen: false, logSink: () => undefined });
  apps.push(app);
  return app;
}
afterAll(async () => {
  for (const a of apps) await a.stop();
});

const coordination = (app: App) => app.kernel.diagnostics.snapshot().components.find((c) => c.component === 'coordination')?.summary;
const redisLine = (app: App) => app.kernel.diagnostics.snapshot().components.find((c) => c.component === 'plugin:bus-redis');

describe('coordination (P8-03 step 3)', () => {
  it('one process by default: events, rate limits and locks in memory (SQLite) or locks in Postgres', async () => {
    const app = await replica(`storage:\n  dsn: "${testDsn()}"\n`);
    await app.start();
    expect(app.kernel.services.get(RATE_LIMITER).kind).toBe('memory');
    expect(app.kernel.services.tryGet(BUS_TRANSPORT)).toBeUndefined();
    expect(coordination(app)).toBe(testingPostgres() ? 'events and rate limits in this process; locks and session leases in Postgres' : 'events, rate limits and locks in this process');
  });

  it('the plugin with no redis.url changes nothing and says so', async () => {
    const app = await replica('plugins: ["@oneagento/bus-redis"]\n');
    await app.start();
    expect(redisLine(app)).toMatchObject({ status: 'disabled' });
    expect(coordination(app)).toBe('events, rate limits and locks in this process');
  });

  it('a redis.url naming a secret that is not set is degraded, and nothing is replaced', async () => {
    const app = await replica('plugins: ["@oneagento/bus-redis"]\nredis:\n  url: "redis://:${secret:REDIS_TEST_MISSING}@127.0.0.1:1"\n');
    await app.start();
    expect(redisLine(app)).toMatchObject({ status: 'degraded' });
    expect(redisLine(app)?.summary).toContain('REDIS_TEST_MISSING');
    expect(app.kernel.services.get(RATE_LIMITER).kind).toBe('memory');
  });

  it('Redis down at start: the agent starts, degraded, and limits still count', async () => {
    const app = await replica('plugins: ["@oneagento/bus-redis"]\nredis:\n  url: "redis://127.0.0.1:1"\n');
    const started = await app.start();
    expect(started.fatal).toBe(false);
    expect(redisLine(app)).toMatchObject({ status: 'degraded' });
    expect(redisLine(app)?.summary).toMatch(/not reachable/);
    const limiter = app.kernel.services.get(RATE_LIMITER);
    expect([await limiter.allow('k', 1, 0), await limiter.allow('k', 1, 1)]).toEqual([true, false]);
  }, 20_000);

  describe.skipIf(!REDIS)('two replicas on one Redis (AGENTO_TEST_REDIS)', () => {
    it('share events, rate limits and locks', async () => {
      const yaml = `plugins: ["@oneagento/bus-redis"]\nredis:\n  url: "${REDIS ?? ''}"\n  prefix: ${prefix}\n`;
      const a = await replica(yaml);
      const b = await replica(yaml);
      const probe = createClient({ url: REDIS });
      await probe.connect();
      await a.start();
      await b.start();
      // Started means subscribed (CI once lost the first event to a SUBSCRIBE still in flight).
      const subscribers = await probe.sendCommand(['PUBSUB', 'NUMSUB', `${prefix}:events`]);
      await probe.close();
      expect(subscribers).toEqual([`${prefix}:events`, 2]);
      expect(coordination(a)).toBe('events, rate limits and locks in Redis');
      expect(redisLine(a)).toMatchObject({ status: 'ok' });
      expect(redisLine(a)?.summary).toContain(`sharing events, rate limits and locks (prefix ${prefix})`);

      const seen: EngineEvent[] = [];
      b.kernel.services.get(EVENT_BUS).subscribe('s-shared', (e) => seen.push(e));
      a.kernel.services.get(EVENT_BUS).publish({ v: EVENT_VERSION, id: 'evt_x', seq: 1, sessionId: 's-shared', ts: 1, type: 'session.closed', payload: {} } as unknown as EngineEvent);
      const end = Date.now() + 3_000;
      while (!seen.length && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
      expect(seen.map((e) => e.id)).toEqual(['evt_x']);

      const now = Date.now();
      expect(await a.kernel.services.get(RATE_LIMITER).allow('shared', 1, now)).toBe(true);
      expect(await b.kernel.services.get(RATE_LIMITER).allow('shared', 1, now)).toBe(false);

      const lock = await a.kernel.services.get(LOCKS).tryAcquire('singleton');
      expect(lock).toBeDefined();
      expect(await b.kernel.services.get(LOCKS).tryAcquire('singleton')).toBeUndefined();
      // Stopping a replica gives its locks up.
      await a.stop();
      apps.splice(apps.indexOf(a), 1);
      expect(lock?.lost.aborted).toBe(true);
      expect(await b.kernel.services.get(LOCKS).tryAcquire('singleton')).toBeDefined();
    });
  });
});
