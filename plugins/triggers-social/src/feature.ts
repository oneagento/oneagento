import { CONFIG, SECRETS } from '@oneagento/config';
import type { ConfigService, Feature } from '@oneagento/config';
import { CHANNEL_WATCHERS } from '@oneagento/channels';
import { INBOUND_SOURCE_TYPES, sourceDefs } from '@oneagento/triggers';
import { instagramSource, redditSource, twitterSource, youtubeSource } from './sources.ts';
import { WatchHub, watchSource } from './watch.ts';

/** The credential settings each type needs, with their defaults (Python's environment variable names). */
export const CREDENTIALS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  reddit: { client_id: '${secret:REDDIT_CLIENT_ID}', client_secret: '${secret:REDDIT_CLIENT_SECRET}' },
  twitter: { bearer_token: '${secret:TWITTER_BEARER_TOKEN}' },
  x: { bearer_token: '${secret:TWITTER_BEARER_TOKEN}' },
  instagram: { access_token: '${secret:META_ACCESS_TOKEN}' },
  facebook: { access_token: '${secret:META_ACCESS_TOKEN}' },
};

const SOCIAL_TYPES = ['reddit', 'youtube', 'twitter', 'x', 'instagram', 'facebook', 'telegram', 'discord'];

/** Why a chat bot cannot hand over messages, or undefined when it is on. */
export function botProblem(config: ConfigService, channel: 'telegram' | 'discord'): string | undefined {
  let on: boolean;
  try {
    on = config.get<boolean>(`channels.${channel}.enabled`) === true;
  } catch {
    // No such section: the channel package is not in this build.
    on = false;
  }
  return on ? undefined : `the ${channel} bot is off: set channels.${channel}.enabled: true (with its bot token); the source reads the chats through that bot`;
}

/**
 * Social inbound sources (spec 15 §4.3, NTF-030–045, ADR 0025): `reddit`, `youtube`,
 * `twitter` (X) and `instagram` (Instagram media and Facebook page posts) poll the platforms;
 * `telegram` and `discord` read chats through the agent's own running bot. All are configured
 * as `notifications.sources` entries; this plugin owns no config section.
 */
export function socialFeature(): Feature {
  return {
    name: 'triggers-social',
    plugin: {
      name: 'triggers-social',
      requires: ['inbound', 'channels'],
      setup(ctx) {
        const config = () => ctx.services.get(CONFIG);
        ctx.register(INBOUND_SOURCE_TYPES, 'reddit', redditSource);
        ctx.register(INBOUND_SOURCE_TYPES, 'youtube', youtubeSource);
        ctx.register(INBOUND_SOURCE_TYPES, 'twitter', twitterSource);
        ctx.register(INBOUND_SOURCE_TYPES, 'x', twitterSource);
        ctx.register(INBOUND_SOURCE_TYPES, 'instagram', instagramSource);
        ctx.register(INBOUND_SOURCE_TYPES, 'facebook', instagramSource);
        for (const channel of ['telegram', 'discord'] as const) {
          const hub = new WatchHub(channel);
          ctx.register(CHANNEL_WATCHERS, `social-${channel}`, hub.watcher());
          ctx.register(INBOUND_SOURCE_TYPES, channel, watchSource(hub, () => botProblem(config(), channel)));
        }
        ctx.onCheck(() => {
          const defs = sourceDefs(config()).filter((d) => d.enabled);
          const social = defs.filter((d) => SOCIAL_TYPES.includes(d.type));
          if (!social.length) {
            ctx.diagnostics.ok('no social sources are on (notifications.sources)');
            return;
          }
          const problems = social.flatMap((d) => {
            if (d.type === 'telegram' || d.type === 'discord') {
              const off = botProblem(config(), d.type);
              return off ? [`source '${d.name}': ${off}`] : [];
            }
            const secrets = ctx.services.tryGet(SECRETS);
            const missing = Object.entries(CREDENTIALS[d.type] ?? {}).flatMap(([field, fallback]) => {
              const value = typeof d.settings[field] === 'string' && d.settings[field] ? (d.settings[field] as string) : fallback;
              return secrets ? secrets.interpolate(value).missing : [];
            });
            return missing.length ? [`source '${d.name}' (${d.type}) needs ${missing.join(', ')} (agento secrets set ${missing[0] ?? 'NAME'} <value>)`] : [];
          });
          if (problems.length) ctx.diagnostics.degraded(problems.join('; '), { fix: { kind: 'config', path: 'notifications.sources', hint: 'set the missing secrets, or turn on the chat bot a telegram/discord source reads through' } });
          else ctx.diagnostics.ok(`${social.length} social source(s): ${social.map((d) => `${d.name} (${d.type})`).join(', ')}`);
        });
      },
    },
  };
}
