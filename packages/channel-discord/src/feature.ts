import { POSTURE_RULES } from '@oneagento/auth';
import type { PostureRule } from '@oneagento/auth';
import { botToken, openAsOwnerRule, runChannel } from '@oneagento/channels';
import type { ChatChannelConfig } from '@oneagento/channels';
import { CONFIG, SECRETS } from '@oneagento/config';
import type { ConfigService, Feature, SecretResolver } from '@oneagento/config';
import { describeError } from '@oneagento/kernel';
import type { FixHint } from '@oneagento/kernel';
import { NOTIFY_SINK_TYPES } from '@oneagento/triggers';
import type { SinkFactory } from '@oneagento/triggers';
import { DiscordAdapter, sendText } from './adapter.ts';
import { DiscordApi } from './api.ts';

export interface DiscordConfig extends ChatChannelConfig {
  enabled: boolean;
  bot_token?: string;
  owner_ids: string[];
  guild_ids: string[];
  allow_dms: boolean;
  api_root: string;
}

const TOKEN_FIX: FixHint = { kind: 'config', path: 'channels.discord.bot_token', hint: 'set channels.discord.bot_token (a ${secret:NAME} reference) or the DISCORD_BOT_TOKEN environment variable' };

function settingsOf(config: ConfigService): DiscordConfig {
  return config.get<DiscordConfig>('channels.discord');
}

/** The bot token: `bot_token` (a secret reference), else the DISCORD_BOT_TOKEN secret or variable (CH-131). */
export function discordToken(config: ConfigService, secrets: SecretResolver): { token?: string; problem?: string } {
  return botToken(config, secrets, 'discord', 'DISCORD_BOT_TOKEN');
}

const IDENTITY = { type: 'discord', title: 'Discord bot', settings: settingsOf, allowed: (c: DiscordConfig) => c.owner_ids, allowedPath: 'channels.discord.owner_ids' };

/** TST-0832: `"all"` without an auth chain entry gives every Discord user the owner's rights. */
export const discordPosture: PostureRule = openAsOwnerRule(IDENTITY);

/** The notifier's `discord` sink (TST-1100, TST-1101, CH-139): works with the token alone, channel on or off. */
export function discordSink(api: () => DiscordApi | string): SinkFactory {
  return (settings) => ({
    async deliver(_alert, text) {
      const channelId = String(settings.channel_id ?? '').trim();
      if (!channelId) return { ok: false, error: 'no channel_id for the discord sink (set notify_router.discord_channel_id or the sink\'s channel_id)' };
      const client = api();
      if (typeof client === 'string') return { ok: false, error: client };
      try {
        await sendText(client, channelId, text);
        return { ok: true };
      } catch (err) {
        return { ok: false, error: describeError(err) };
      }
    },
  });
}

/**
 * The Discord channel (ADR 0016). Runs while `channels.discord.enabled` is on and a
 * token is set; a change of token or API root reconnects, other settings apply at once.
 */
/** `offForRun`: the run flag that keeps the bot off (`--no-discord`). */
export function discordFeature(options: { fetch?: typeof fetch; backoffMs?: () => number; offForRun?: string; startRetry?: { firstMs: number; maxMs: number } } = {}): Feature {
  return {
    name: 'channel-discord',
    plugin: {
      name: 'channel-discord',
      requires: ['engine', 'server', 'channels'],
      setup(ctx) {
        const s = ctx.services;
        const apiFor = (token: string) => new DiscordApi({ token, apiRoot: settingsOf(s.get(CONFIG)).api_root, ...(options.fetch ? { fetch: options.fetch } : {}) });
        ctx.register(POSTURE_RULES, 'discord', discordPosture);
        ctx.register(NOTIFY_SINK_TYPES, 'discord', discordSink(() => {
          const { token, problem } = discordToken(s.get(CONFIG), s.get(SECRETS));
          return token ? apiFor(token) : `${problem ?? 'no bot token'}: ${TOKEN_FIX.hint}`;
        }));
        runChannel(ctx, {
          ...IDENTITY,
          ...(options.offForRun ? { offForRun: options.offForRun } : {}),
          ...(options.startRetry ? { startRetry: options.startRetry } : {}),
          setup: '1. Make an application with a bot in the Discord developer portal, and turn on its Message Content Intent. 2. Store its token: `agento secrets set DISCORD_BOT_TOKEN`. 3. Set channels.discord: { enabled: true, owner_ids: ["<your Discord user id>"] }. 4. Start `agento run`. Everyone on that list speaks as the owner.',
          token: discordToken,
          tokenFix: TOKEN_FIX,
          restartKey: (c) => c.api_root,
          adapter: (token, router, onFatal) => new DiscordAdapter({
            api: apiFor(token), logger: ctx.logger, guildIds: () => settingsOf(s.get(CONFIG)).guild_ids, allowDms: () => settingsOf(s.get(CONFIG)).allow_dms, onFatal,
            commands: [{ name: 'help', description: 'List the commands' }, ...router.commands.map((c) => ({ name: c.name, description: c.summary, ...(c.arg ? { arg: c.arg } : {}) }))],
            ...(options.backoffMs ? { backoffMs: options.backoffMs } : {}),
          }),
          listening: (adapter) => `${adapter.me?.username ?? 'the bot'} is listening`,
        });
      },
    },
  };
}
