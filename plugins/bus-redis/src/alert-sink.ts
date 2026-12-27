import { z } from 'zod';
import type { NotifySink, SinkFactory } from '@oneagento/triggers';
import { describeError } from '@oneagento/kernel';
import { withTimeout } from './redis.ts';
import type { RedisClient } from './redis.ts';

const Name = z.string().min(1).max(256);
const Settings = z.object({ stream: Name.optional(), channel: Name.optional(), max_length: z.number().int().min(1).max(10_000_000).default(10_000) })
  .refine((s) => !(s.stream && s.channel), 'set stream or channel, not both');

/**
 * Alerts for other programs. A `stream` keeps them until they are read (the newest `max_length`); a `channel`
 * reaches only who listens now, so nobody listening counts as not delivered and is tried again.
 */
export function redisAlertSink(client: () => RedisClient, prefix: string): SinkFactory {
  return (settings): NotifySink => {
    const { channel, max_length, stream = `${prefix}:alerts` } = Settings.parse(settings);
    return {
      async deliver({ id, userId, level, text, source, createdAt }) {
        const body = JSON.stringify({ id, userId, level, text, source, createdAt });
        try {
          if (!channel) {
            await withTimeout(client().sendCommand(['XADD', stream, 'MAXLEN', '~', String(max_length), '*', 'id', id, 'alert', body]));
            return { ok: true };
          }
          const heard = Number(await withTimeout(client().sendCommand(['PUBLISH', channel, body])));
          return heard > 0 ? { ok: true } : { ok: false, error: `nobody listens on the Redis channel '${channel}'` };
        } catch (err) {
          return { ok: false, error: `Redis: ${describeError(err)}` };
        }
      },
    };
  };
}
