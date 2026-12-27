import { createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { POSTURE_RULES } from '@oneagento/auth';
import type { PostureRule } from '@oneagento/auth';
import { botToken, openAsOwnerRule, runChannel } from '@oneagento/channels';
import type { ChatChannelConfig } from '@oneagento/channels';
import { CONFIG, SECRETS } from '@oneagento/config';
import type { ConfigService, Feature, SecretResolver } from '@oneagento/config';
import { describeError } from '@oneagento/kernel';
import type { FixHint } from '@oneagento/kernel';
import { HTTP_ROUTES, HttpProblem, PUBLIC_ADDRESSES } from '@oneagento/server';
import type { RouteModule } from '@oneagento/server';
import { NOTIFY_SINK_TYPES } from '@oneagento/triggers';
import type { SinkFactory } from '@oneagento/triggers';
import { TelegramAdapter, sendMarkdown } from './adapter.ts';
import { TelegramApi } from './api.ts';
import type { TgUpdate } from './api.ts';

export interface TelegramConfig extends ChatChannelConfig {
  enabled: boolean;
  bot_token?: string;
  allowed_chat_ids: string[];
  poll_interval_seconds: number;
  api_root: string;
  mode: 'polling' | 'webhook';
  webhook_url: string;
  unknown_chat_reply: 'silent' | 'hint';
}

const TOKEN_FIX: FixHint = { kind: 'config', path: 'channels.telegram.bot_token', hint: 'set channels.telegram.bot_token (a ${secret:NAME} reference) or the TELEGRAM_BOT_TOKEN environment variable' };

function settingsOf(config: ConfigService): TelegramConfig {
  return config.get<TelegramConfig>('channels.telegram');
}

/** The bot token: `bot_token` (a secret reference), else the TELEGRAM_BOT_TOKEN secret or variable (CH-111). */
export function telegramToken(config: ConfigService, secrets: SecretResolver): { token?: string; problem?: string } {
  return botToken(config, secrets, 'telegram', 'TELEGRAM_BOT_TOKEN');
}

export const WEBHOOK_PATH = '/api/v2/channels/telegram/webhook';
const WEBHOOK_FIX: FixHint = { kind: 'config', path: 'channels.telegram.webhook_url', hint: 'set channels.telegram.webhook_url (or media.public_base_url) to the public https address Telegram can reach, or use mode: polling' };

/** Where Telegram posts updates: `webhook_url`, else `media.public_base_url`, plus the route. */
export function webhookUrl(config: ConfigService, c: TelegramConfig): string {
  const base = (c.webhook_url || config.get<string>('media.public_base_url')).trim().replace(/\/+$/, '');
  return base && !base.endsWith(WEBHOOK_PATH) ? `${base}${WEBHOOK_PATH}` : base;
}

/**
 * The secret Telegram sends with each webhook post (X-Telegram-Bot-Api-Secret-Token). Made from
 * the token, so there is nothing more to set up; whoever has the token controls the bot anyway.
 */
export function webhookSecret(token: string): string {
  return createHash('sha256').update(`agento telegram webhook\n${token}`).digest('base64url');
}

const IDENTITY = { type: 'telegram', title: 'Telegram bot', settings: settingsOf, allowed: (c: TelegramConfig) => c.allowed_chat_ids, allowedPath: 'channels.telegram.allowed_chat_ids' };

/** TST-0832: `"all"` without an auth chain entry gives every Telegram user the owner's rights. */
export const telegramPosture: PostureRule = openAsOwnerRule(IDENTITY);

/** The notifier's `telegram` sink (TST-1098..1101): works with the token alone, channel on or off. */
export function telegramSink(api: () => TelegramApi | string): SinkFactory {
  return (settings) => ({
    async deliver(_alert, text) {
      const chatId = String(settings.chat_id ?? '').trim();
      if (!chatId) return { ok: false, error: 'no chat_id for the telegram sink (set notify_router.telegram_chat_id or the sink\'s chat_id)' };
      const client = api();
      if (typeof client === 'string') return { ok: false, error: client };
      try {
        await sendMarkdown(client, chatId, text);
        return { ok: true };
      } catch (err) {
        return { ok: false, error: describeError(err) };
      }
    },
  });
}

/**
 * The Telegram channel (ADR 0015). Runs while `channels.telegram.enabled` is on and a
 * token is set; a change of token or server restarts it, other settings apply at once.
 */
/** `offForRun`: the run flag that keeps the bot off (`--no-telegram`). */
export function telegramFeature(options: { fetch?: typeof fetch; offForRun?: string; stopBudgetMs?: number; startRetry?: { firstMs: number; maxMs: number } } = {}): Feature {
  return {
    name: 'channel-telegram',
    plugin: {
      name: 'channel-telegram',
      requires: ['engine', 'server', 'channels'],
      setup(ctx) {
        const s = ctx.services;
        const apiFor = (token: string) => new TelegramApi({ token, apiRoot: settingsOf(s.get(CONFIG)).api_root, ...(options.fetch ? { fetch: options.fetch } : {}) });
        ctx.register(POSTURE_RULES, 'telegram', telegramPosture);
        ctx.register(NOTIFY_SINK_TYPES, 'telegram', telegramSink(() => {
          const { token, problem } = telegramToken(s.get(CONFIG), s.get(SECRETS));
          return token ? apiFor(token) : `${problem ?? 'no bot token'}: ${TOKEN_FIX.hint}`;
        }));

        // The running bot, for webhook posts; a post that comes while it is not taking them gets a 404.
        let current: { adapter: TelegramAdapter; secret: string } | undefined;
        const webhookRoutes: RouteModule = (router) => {
          router.add({
            method: 'POST', path: WEBHOOK_PATH, surface: 'public', public: 'Telegram sends the secret made for this bot in X-Telegram-Bot-Api-Secret-Token',
            errors: [401, 404], summary: 'Telegram posts bot updates here (channels.telegram.mode: webhook)', response: z.object({ ok: z.literal(true) }),
            handler: async ({ req }) => {
              const bot = current;
              if (!bot || settingsOf(s.get(CONFIG)).mode !== 'webhook') throw new HttpProblem(404, 'Not Found', 'the Telegram bot is not taking webhook updates', { code: 'not_found' });
              const raw = req.headers['x-telegram-bot-api-secret-token'];
              const given = Buffer.from(String(Array.isArray(raw) ? raw[0] : raw ?? ''));
              const want = Buffer.from(bot.secret);
              if (given.length !== want.length || !timingSafeEqual(given, want)) throw new HttpProblem(401, 'Unauthorized', 'missing or wrong secret token', { code: 'bad_secret' });
              const update = req.body as TgUpdate | undefined;
              if (typeof update?.update_id !== 'number') return { ok: true as const };
              if (!(await bot.adapter.receive(update))) throw new HttpProblem(404, 'Not Found', 'the Telegram bot is not taking webhook updates', { code: 'not_found' });
              return { ok: true as const };
            },
          });
        };
        ctx.register(HTTP_ROUTES, 'telegram-webhook', webhookRoutes);
        // Telegram posts to this address through a tunnel or proxy: its host is one of ours.
        ctx.register(PUBLIC_ADDRESSES, 'telegram-webhook', () => {
          const c = settingsOf(s.get(CONFIG));
          return c.enabled && c.mode === 'webhook' ? webhookUrl(s.get(CONFIG), c) : '';
        });

        runChannel(ctx, {
          ...IDENTITY,
          ...(options.offForRun ? { offForRun: options.offForRun } : {}),
          ...(options.stopBudgetMs ? { stopBudgetMs: options.stopBudgetMs } : {}),
          ...(options.startRetry ? { startRetry: options.startRetry } : {}),
          setup: '1. Make a bot with @BotFather in Telegram. 2. Store its token: `agento secrets set TELEGRAM_BOT_TOKEN`. 3. Set channels.telegram: { enabled: true, unknown_chat_reply: hint }. 4. Start `agento run` and write to the bot: it answers with the id of the chat. 5. Put that id into channels.telegram.allowed_chat_ids and restart. Everyone on that list speaks as the owner.',
          token: telegramToken,
          tokenFix: TOKEN_FIX,
          restartKey: (c) => [c.api_root, c.mode, c.mode === 'webhook' ? webhookUrl(s.get(CONFIG), c) : ''].join('\n'),
          problem: (config, c) => {
            if (c.mode !== 'webhook') return undefined;
            const url = webhookUrl(config, c);
            if (!url) return { summary: 'webhook mode needs the public address Telegram can reach', fix: WEBHOOK_FIX };
            if (!url.startsWith('https://')) return { summary: `Telegram only posts to https addresses, not ${url}`, fix: WEBHOOK_FIX };
            return undefined;
          },
          adapter: (token, router, onFatal) => {
            const c = settingsOf(s.get(CONFIG));
            const secret = webhookSecret(token);
            const adapter = new TelegramAdapter({
              api: apiFor(token), logger: ctx.logger, backoffMs: () => settingsOf(s.get(CONFIG)).poll_interval_seconds * 1000,
              commands: [{ command: 'help', description: 'List the commands' }, ...router.commands.map((cmd) => ({ command: cmd.name, description: cmd.summary }))],
              onFatal,
              ...(c.mode === 'webhook' ? { webhook: { url: webhookUrl(s.get(CONFIG), c), secret } } : {}),
            });
            current = { adapter, secret };
            return adapter;
          },
          listening: (adapter) => `@${adapter.me?.username ?? adapter.me?.id} is listening`,
        });
      },
    },
  };
}
