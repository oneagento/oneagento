import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { authFeature } from '@oneagento/auth';
import { discordFeature } from '@oneagento/channel-discord';
import { channelsFeature } from '@oneagento/channels';
import { CLOCK, SECRETS } from '@oneagento/config';
import type { Feature } from '@oneagento/config';
import { ENGINE, EVENT_BUS, HUB, engineFeature } from '@oneagento/engine';
import { LLM, MODEL_CATALOG, ModelCatalog, registerLlmSchema } from '@oneagento/llm';
import type { Gateway } from '@oneagento/llm';
import { serverFeature } from '@oneagento/server';
import { CONVERSATIONS } from '@oneagento/store';
import { FakeLlm, operator, testDsn, testingPostgres } from '@oneagento/testkit';
import { heartbeatFeature, triggersFeature } from '@oneagento/triggers';
import { createApp } from '../src/index.ts';
import type { App } from '../src/index.ts';
import { freePorts } from './ports.ts';
import { FakeDiscord, until } from '../../channel-discord/test/fake-discord.ts';

/**
 * Several replicas of one instance (ADR 0030 step 4): one Postgres schema, and with
 * AGENTO_TEST_REDIS one Redis carrying events between them.
 */
const REDIS = process.env.AGENTO_TEST_REDIS;

const fakeLlmFeature = (llm: FakeLlm): Feature => ({
  name: 'llm', schema: registerLlmSchema,
  plugin: {
    name: 'llm',
    setup: (ctx) => {
      ctx.services.provideValue(LLM, llm as unknown as Gateway);
      ctx.services.provide(MODEL_CATALOG, (c) => new ModelCatalog({ secrets: c.get(SECRETS), clock: c.get(CLOCK), fetch: (async () => new Response('offline', { status: 503 })) as typeof fetch }));
    },
  },
});

interface Replica {
  app: App;
  llm: FakeLlm;
}

const running: Replica[] = [];
afterAll(async () => {
  for (const r of running.splice(0)) await r.app.stop();
});

async function replica(yaml: string, dc: FakeDiscord, llm = new FakeLlm(), listen = false): Promise<Replica> {
  const root = join(mkdtempSync(join(tmpdir(), 'agento-replica-')), '.agento');
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'agento.yaml'), yaml);
  const app = await createApp({
    root, mode: 'server', listen, env: { DISCORD_BOT_TOKEN: dc.token }, logSink: () => undefined,
    features: [
      authFeature({ adminToken: () => 'admin' }), fakeLlmFeature(llm), engineFeature({ sessionLogDir: join(root, 'logs', 'sessions') }), serverFeature({ mode: 'server', listen }),
      triggersFeature(), heartbeatFeature(), channelsFeature(), discordFeature({ fetch: dc.fetch, backoffMs: () => 10 }),
    ],
  });
  const started = await app.start();
  expect(started.failed).toEqual([]);
  const r = { app, llm };
  running.push(r);
  return r;
}

const summary = (r: Replica, component: string) => r.app.kernel.diagnostics.snapshot().components.find((c) => c.component === component)?.summary ?? '';

describe.skipIf(!testingPostgres())('replicas on one Postgres (P8-03 step 4)', () => {
  it('one runs the bot and the heartbeat; a conversation goes on from either; the other takes the bot over when the first stops', async () => {
    const dc = new FakeDiscord();
    await dc.listen();
    try {
      const prefix = `t-rep-${Math.random().toString(36).slice(2)}`;
      const yaml = [
        `storage:\n  dsn: "${testDsn()}"`,
        'channels:\n  discord:\n    enabled: true\n    owner_ids: [100]\n    api_root: https://discord.test/api/v10',
        // On, but quiet all day: the check-ins never call the model here.
        'heartbeat:\n  enabled: true\n  quiet_hours: ["00:00-23:59"]',
        ...(REDIS ? [`plugins: ["@oneagento/bus-redis"]\nredis:\n  url: "${REDIS}"\n  prefix: ${prefix}`] : []),
      ].join('\n');
      const a = await replica(yaml, dc, new FakeLlm([{ text: 'answered by a' }]));
      const b = await replica(yaml, dc, new FakeLlm([{ text: 'answered by b' }, { text: 'b again' }]));

      expect(summary(a, 'coordination')).toBe(REDIS ? 'events, rate limits and locks in Redis; session leases in Postgres' : 'events and rate limits in this process; locks and session leases in Postgres');
      await until(() => dc.connected === 1);
      expect(summary(a, 'plugin:channel-discord')).toMatch(/is listening/);
      expect(summary(b, 'plugin:channel-discord')).toBe('on standby: another replica runs the Discord bot');
      expect(summary(b, 'plugin:heartbeat')).toBe('on standby: another replica runs the check-ins');
      expect(a.app.kernel.services.get(HUB).replica).not.toBe(b.app.kernel.services.get(HUB).replica);

      // A direct message goes to the replica running the bot, and its turn runs there.
      dc.message('hello', { author: '100' });
      await until(() => dc.texts('dm-100').length === 1);
      expect(dc.texts('dm-100')).toEqual(['answered by a']);
      const [session] = await b.app.kernel.services.get(CONVERSATIONS).listSessions({ ownerUserId: 'owner' });
      if (!session) throw new Error('no conversation');
      await a.app.kernel.services.get(HUB).idle(session.id);

      // The same conversation from the other replica (an API call that landed there): it runs there.
      const reply = await b.app.kernel.services.get(ENGINE).ask({ surface: 'api', principal: operator(), target: { sessionId: session.id }, content: [{ type: 'text', text: 'and now?' }] });
      expect(reply).toMatchObject({ sessionId: session.id, status: 'ok', text: 'answered by b' });
      expect([a.llm.requests.length, b.llm.requests.length]).toEqual([1, 1]);
      // With events shared, the bot on the first replica shows that answer in Discord too.
      if (REDIS) await until(() => dc.texts('dm-100').length === 2);

      // The replica with the bot stops: the other takes the bot over (it tries every 10 s).
      await a.app.stop();
      running.splice(running.indexOf(a), 1);
      await until(() => dc.connected === 1 && /is listening/.test(summary(b, 'plugin:channel-discord')), 15_000);
      await until(() => summary(b, 'plugin:heartbeat').startsWith('on: every'), 5_000);
      dc.message('still there?', { author: '100' });
      await until(() => dc.texts('dm-100').includes('b again'));
    } finally {
      await dc.close();
    }
  }, 30_000);

  it('a changed setting reaches the other copy, and both keep what the other added', async () => {
    const dc = new FakeDiscord();
    const dsn = testDsn();
    const ports = await freePorts(2);
    // The port is a setting of its own on each copy.
    const yaml = (i: number) => `storage:\n  dsn: "${dsn}"\nserver:\n  port: ${ports[i] ?? 0}\n`;
    const [a, b] = [await replica(yaml(0), dc, undefined, true), await replica(yaml(1), dc, undefined, true)];
    const operatorOf = { kind: 'operator' as const, id: 'test' };
    a.app.config.patch([{ path: 'logging.level', value: 'error' }], operatorOf);
    await until(() => b.app.config.get('logging.level') === 'error', 8_000);
    b.app.config.patch([{ path: 'logging.levels', value: { http: 'debug' } }], operatorOf);
    await until(() => (a.app.config.get('logging.levels') as Record<string, string>).http === 'debug', 8_000);
    // The API shows and changes the newest settings, whichever copy a request lands on.
    const ask = async (i: number, path: string, init: RequestInit = {}) => (await fetch(`http://127.0.0.1:${ports[i] ?? 0}/api/v2/config${path}`, { ...init, headers: { authorization: 'Bearer admin', 'content-type': 'application/json' } })).json();
    await ask(0, '', { method: 'PATCH', body: JSON.stringify({ ops: [{ path: 'logging.level', value: 'warn' }] }) });
    expect(await ask(1, '/explain?path=logging.level')).toMatchObject({ value: 'warn', layer: 'runtime' });
    a.app.config.reset(['logging.level']);
    await until(() => b.app.config.get('logging.level') === 'info', 8_000);
    expect(b.app.config.get('logging.levels')).toEqual({ http: 'debug' });
  }, 30_000);

  it('two agents share one database and one Redis, each under its own storage.prefix', async () => {
    const dc = new FakeDiscord();
    const names = ['shop', 'salon'].map((n) => `t_${process.env.AGENTO_TEST_RUN ?? 'x'}_${n}_${Math.random().toString(36).slice(2, 8)}`);
    const yaml = (prefix: string) => [
      `storage:\n  dsn: "${process.env.AGENTO_TEST_PG ?? ''}"\n  prefix: ${prefix}`,
      'heartbeat:\n  enabled: true\n  quiet_hours: ["00:00-23:59"]',
      ...(REDIS ? [`plugins: ["@oneagento/bus-redis"]\nredis:\n  url: "${REDIS}"`] : []),
    ].join('\n');
    const [shop, salon] = await Promise.all([replica(yaml(names[0] ?? ''), dc, new FakeLlm([{ text: 'from the shop' }])), replica(yaml(names[1] ?? ''), dc, new FakeLlm([{ text: 'from the salon' }]))]);
    expect(summary(shop, 'store')).toContain(`Postgres, tables in '${names[0] ?? ''}'`);
    if (REDIS) expect(summary(salon, 'plugin:bus-redis')).toContain(`(prefix ${names[1] ?? ''})`);
    // Copies of one agent would share this; two agents each run their own.
    for (const r of [shop, salon]) await until(() => summary(r, 'plugin:heartbeat').startsWith('on: every'), 5_000);

    const seen: string[] = [];
    salon.app.kernel.services.get(EVENT_BUS).subscribeAll((e) => void seen.push(e.type), { remote: true });
    const ask = (r: Replica) => r.app.kernel.services.get(ENGINE).ask({ surface: 'api', principal: operator(), content: [{ type: 'text', text: 'hello' }] });
    const reply = await ask(shop);
    expect(reply.text).toBe('from the shop');
    const store = (r: Replica) => r.app.kernel.services.get(CONVERSATIONS);
    expect(await store(shop).listSessions({})).toHaveLength(1);
    expect(await store(salon).listSessions({})).toEqual([]);
    expect(await store(salon).getSession(reply.sessionId)).toBeUndefined();
    await new Promise((r) => setTimeout(r, 300));
    expect(seen).toEqual([]);
    expect((await ask(salon)).text).toBe('from the salon');
    expect(await store(salon).listSessions({})).toHaveLength(1);
    expect(seen.length).toBeGreaterThan(0);
  }, 30_000);
});
