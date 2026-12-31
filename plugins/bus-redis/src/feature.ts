import { z } from 'zod';
import { CONFIG, REDACTOR, SECRETS, meta } from '@oneagento/config';
import type { Feature } from '@oneagento/config';
import { BUS_TRANSPORT, EVENT_BUS } from '@oneagento/engine';
import { LOCKS, RATE_LIMITER, describeError } from '@oneagento/kernel';
import { NOTIFY_SINK_TYPES } from '@oneagento/triggers';
import { redisAlertSink } from './alert-sink.ts';
import { RedisBusTransport, RedisLocks, RedisRateLimiter, redisClient, withTimeout } from './redis.ts';
import type { RedisClient } from './redis.ts';

export const REDIS_SECTION = 'redis';

export interface RedisSection {
  url: string;
  prefix: string;
  events: boolean;
  rate_limits: boolean;
  locks: boolean;
  lock_ttl_seconds: number;
}

/** Where the client connects, for messages: never the password. */
function hostOf(url: string): string {
  try {
    const u = new URL(url);
    return `${u.hostname}:${u.port || '6379'}`;
  } catch {
    return 'the configured address';
  }
}

/**
 * Replicas of one instance share events, rate limits and locks through Redis (ADR 0030;
 * architecture 13 §5). Listed under `plugins:`, it replaces the in-process
 * defaults with the parts `redis.*` turns on. Changes apply on restart.
 */
export function busRedisFeature(): Feature {
  return {
    name: 'bus-redis',
    schema(registry) {
      registry.section(
        REDIS_SECTION,
        z
          .object({
            url: z.string().default('').meta(meta({ description: 'The Redis server, e.g. redis://redis:6379/0 or rediss://user:${secret:REDIS_PASSWORD}@host:6380 (TLS). Every replica of this instance points at the same one. Empty: the plugin does nothing.' })),
            prefix: z.string().regex(/^[A-Za-z0-9_.-]{0,64}$/, 'letters, digits, _ . - (at most 64)').default('')
              .meta(meta({ description: 'Starts every key and channel name. Replicas of one instance share it; give other instances on the same Redis their own. Empty: storage.prefix, or `agento` when that is empty too.' })),
            events: z.boolean().default(true).meta(meta({ description: 'Send events to the other replicas, so a client connected to any of them sees every conversation live.' })),
            rate_limits: z.boolean().default(true).meta(meta({ description: 'Count rate limits (messages, requests, pairing attempts) across replicas. While Redis is unreachable each replica counts on its own.' })),
            locks: z.boolean().default(true).meta(meta({ description: 'Keep named locks in Redis. Off: they stay in Postgres (advisory locks) or in the process.' })),
            lock_ttl_seconds: z.number().int().min(5).max(600).default(30).meta(meta({ description: 'How long a lock outlives a replica that stopped renewing it (crash, lost network).' })),
          })
          .prefault({})
          .meta(meta({ impact: 'restart', mutableBy: 'operator' })),
      );
    },
    plugin: {
      name: 'bus-redis',
      requires: ['engine'],
      setup(ctx) {
        const s = ctx.services;
        const own = s.get(CONFIG).get<RedisSection>(REDIS_SECTION);
        // One name for the agent in Postgres and Redis, so that setting the first is enough.
        const c = { ...own, prefix: own.prefix || (s.get(CONFIG).get<string>('storage.prefix') ?? '') || 'agento' };
        const noAlerts = (why: string) => ctx.register(NOTIFY_SINK_TYPES, 'redis', () => ({ unavailable: () => why, deliver: async () => ({ ok: false, permanent: true, error: why }) }));
        if (!c.url) {
          noAlerts('redis.url is not set');
          const off = () => ctx.diagnostics.disabled('redis.url is not set; events, rate limits and locks stay in this process');
          ctx.onCheck(off);
          ctx.onStart(off);
          return;
        }
        const { value: url, missing } = s.get(SECRETS).interpolate(c.url);
        const password = (() => {
          try {
            return decodeURIComponent(new URL(url).password);
          } catch {
            return '';
          }
        })();
        if (password) s.tryGet(REDACTOR)?.add(password);
        const where = hostOf(url);
        if (missing.length) {
          noAlerts(`redis.url refers to ${missing.join(', ')}, which is not set`);
          const unset = () => ctx.diagnostics.degraded(`redis.url refers to ${missing.join(', ')}, which is not set; events, rate limits and locks stay in this process`, { fix: { kind: 'config', path: `${REDIS_SECTION}.url`, hint: `agento secrets set ${missing[0] ?? 'NAME'} <value>` } });
          ctx.onCheck(unset);
          ctx.onStart(unset);
          return;
        }

        let lastError: string | undefined;
        let warnedAt = 0;
        const failed = (err: unknown) => {
          lastError = describeError(err);
          // One line a minute at most while Redis is down.
          const now = Date.now();
          if (now - warnedAt > 60_000) {
            warnedAt = now;
            ctx.logger.warn(`Redis at ${where} failed: ${lastError}`);
          }
          report();
        };
        let client: RedisClient | undefined;
        let subscriber: RedisClient | undefined;
        const main = (): RedisClient => (client ??= redisClient(url, failed));
        const sub = (): RedisClient => (subscriber ??= redisClient(url, failed));
        ctx.register(NOTIFY_SINK_TYPES, 'redis', redisAlertSink(main, c.prefix));
        const shared = [c.events && 'events', c.rate_limits && 'rate limits', c.locks && 'locks'].filter((x): x is string => typeof x === 'string');
        const list = shared.length > 1 ? `${shared.slice(0, -1).join(', ')} and ${shared.at(-1) ?? ''}` : shared[0] ?? 'nothing';

        let transport: RedisBusTransport | undefined;
        let locks: RedisLocks | undefined;
        if (c.events) {
          transport = new RedisBusTransport(main(), sub(), c.prefix, failed);
          s.provideValue(BUS_TRANSPORT, transport);
        }
        if (c.rate_limits) s.provideValue(RATE_LIMITER, new RedisRateLimiter(main(), c.prefix, failed));
        if (c.locks) {
          locks = new RedisLocks(main(), c.prefix, { ttlMs: c.lock_ttl_seconds * 1000, ready: () => connect() });
          s.provideValue(LOCKS, locks);
        }

        let started = false;
        const report = () => {
          if (!started) return;
          const ready = main().isReady && (!subscriber || subscriber.isReady);
          if (ready) return ctx.diagnostics.ok(`connected to ${where}; sharing ${list} (prefix ${c.prefix})${transport?.dropped ? `; ${transport.dropped} event(s) not sent while it was down` : ''}`);
          ctx.diagnostics.degraded(`Redis at ${where} is not reachable${lastError ? ` (${lastError})` : ''}: events reach only this replica, rate limits count per replica, and locks cannot be taken until it is back`, {
            fix: { kind: 'config', path: `${REDIS_SECTION}.url`, hint: 'check that Redis is running and reachable, and the address and password are right' },
          });
        };
        ctx.onCheck(() => ctx.diagnostics.ok(`will connect to ${where} and share ${list} (prefix ${c.prefix})`));

        // Once, at this plugin's start or at the first lock asked for before it (whichever comes first).
        let connecting: Promise<void> | undefined;
        const connect = (): Promise<void> => (connecting ??= (async () => {
          started = true;
          // Both at once, waiting at most 3 s: when Redis is down the agent starts anyway and keeps reconnecting.
          await Promise.all([main(), ...(subscriber ? [subscriber] : [])].map(async (cl) => {
            cl.on('ready', report);
            cl.on('end', report);
            cl.on('reconnecting', report);
            const opening = cl.connect();
            opening.catch(failed);
            // A refused connection has already said why; the timeout only stops the wait.
            await withTimeout(opening, 3_000).catch((err: unknown) => (lastError ? report() : failed(err)));
          }));
        })());
        ctx.onStart(async () => {
          await connect();
          if (transport) {
            const t = transport;
            // The bus picks the transport up when it is first built; this covers a bus built before this plugin's setup.
            const bus = s.get(EVENT_BUS);
            if (bus.transportKind() === undefined) ctx.onStop(bus.connect(t));
            // Subscribing needs a connection: retry each time the subscriber becomes ready.
            const subscribe = () => t.start().catch(failed);
            sub().on('ready', () => void subscribe());
            // Started means subscribed: an event published right after start is not missed.
            if (sub().isReady) await withTimeout(subscribe(), 3_000).catch(failed);
          }
          report();
        });
        ctx.onStop(async () => {
          started = false;
          connecting = undefined;
          await locks?.close();
          for (const cl of [client, subscriber]) {
            if (!cl) continue;
            await withTimeout(cl.close(), 2_000).catch(() => cl.destroy());
          }
        });
      },
    },
  };
}
