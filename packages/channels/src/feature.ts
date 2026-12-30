import { randomInt } from 'node:crypto';
import { z } from 'zod';
import { AUTH, channelConfigured, chainOf } from '@oneagento/auth';
import { CLOCK, CONFIG, meta, secretRef } from '@oneagento/config';
import type { Feature, SchemaRegistry } from '@oneagento/config';
import { Principal as PrincipalSchema } from '@oneagento/contracts';
import type { Principal } from '@oneagento/contracts';
import { APPROVALS, ENGINE, EVENT_BUS, HUB, INGRESS } from '@oneagento/engine';
import { token } from '@oneagento/kernel';
import type { Logger, ServiceContainer } from '@oneagento/kernel';
import { HTTP_ROUTES } from '@oneagento/server';
import type { RouteModule } from '@oneagento/server';
import { CONVERSATIONS, MEDIA, SECURITY_EVENTS, USERS } from '@oneagento/store';
import { HEARTBEAT, NOTIFIER } from '@oneagento/triggers';
import type { CommandServices } from './commands.ts';
import type { ChannelHostDeps, ChannelSettings } from './host.ts';
import type { ChannelAdapter } from './types.ts';

// ── config ────────────────────────────────────────────────────────────────

const ids = z.array(z.union([z.string(), z.number()]).transform((v) => String(v).trim())).default([]);

const common = {
  session_scope: z.enum(['per_user', 'per_chat']).default('per_user').meta(meta({ description: '`per_user`: one conversation per person per chat; `per_chat`: the whole chat shares one (Python).' })),
  role: z.string().default('operator').meta(meta({ description: 'Role of an allowed chat when the channel\'s own list decides: it speaks as the owner (identity.default_user_id).' })),
  show_tool_calls: z.boolean().default(true).meta(meta({ description: 'Post a line for each tool the agent calls.' })),
  max_file_mb: z.number().min(0).max(20).default(20).meta(meta({ description: 'Largest file accepted from the chat (the Bot API allows 20 MB); 0 = no files.' })),
};

export function registerChannelsSchema(registry: SchemaRegistry): void {
  registry.section(
    'channels',
    z
      .object({
        telegram: z
          .object({
            enabled: z.boolean().default(false).meta(meta({ description: 'Run the Telegram bot.' })),
            bot_token: secretRef('Token from @BotFather, as a ${secret:NAME} reference. Empty = the TELEGRAM_BOT_TOKEN secret or environment variable.'),
            allowed_chat_ids: ids.meta(meta({ description: 'Chats (or senders) that may talk to the bot when no auth.authenticators channel_allowlist entry covers telegram; "all" = anyone (and they speak as the owner).' })),
            ...common,
            poll_interval_seconds: z.number().min(0.1).max(60).default(1).meta(meta({ description: 'Wait after a failed poll; doubles on each failure, up to 30 s.' })),
            api_root: z.string().default('').meta(meta({ description: 'Bot API server; empty = https://api.telegram.org (set it for a local Bot API server).' })),
            mode: z.enum(['polling', 'webhook']).default('polling').meta(meta({ description: '`polling`: the bot asks Telegram for messages (works anywhere, the default). `webhook`: Telegram posts them to this server\'s public address (server.public), for servers and containers.' })),
            webhook_url: z.string().default('').meta(meta({ description: 'With mode webhook: the public https address Telegram reaches this server at (e.g. https://bot.example.com); /api/v2/channels/telegram/webhook is added. Empty = server.public_url.' })),
            unknown_chat_reply: z.enum(['silent', 'hint']).default('silent').meta(meta({ description: '`silent`: a chat that may not use the bot gets no answer. `hint`: it is told its chat id (at most once an hour per chat), so you can add it to allowed_chat_ids.' })),
          })
          .prefault({}),
        discord: z
          .object({
            enabled: z.boolean().default(false).meta(meta({ description: 'Run the Discord bot.' })),
            bot_token: secretRef('Bot token from the Discord developer portal, as a ${secret:NAME} reference. Empty = the DISCORD_BOT_TOKEN secret or environment variable.'),
            owner_ids: ids.meta(meta({ description: 'Discord user ids (or channel ids) that may talk to the bot when no auth.authenticators channel_allowlist entry covers discord; "all" = anyone (and they speak as the owner).' })),
            guild_ids: ids.transform((v) => v.filter((g) => g.toLowerCase() !== 'all')).meta(meta({ description: 'Servers the bot answers in; empty = every server and direct messages. When set, direct messages are ignored unless allow_dms is on (Python).' })),
            allow_dms: z.boolean().default(false).meta(meta({ description: 'Answer direct messages even when guild_ids limits the servers. Who may speak is still owner_ids or the auth chain.' })),
            ...common,
            api_root: z.string().default('').meta(meta({ description: 'REST API root; empty = https://discord.com/api/v10 (for a proxy or a test stand-in).' })),
          })
          .prefault({}),
      })
      .prefault({})
      .meta(meta({ impact: 'live', mutableBy: 'operator', security: true })),
    'channels',
  );
}

export interface ChatChannelConfig {
  session_scope: 'per_user' | 'per_chat';
  role: string;
  show_tool_calls: boolean;
  max_file_mb: number;
  unknown_chat_reply?: 'silent' | 'hint';
}

export function channelSettings(c: ChatChannelConfig, allowed: string[]): ChannelSettings {
  return {
    allowed, sessionScope: c.session_scope, role: c.role, showToolCalls: c.show_tool_calls, maxFileBytes: Math.round(c.max_file_mb * 1_048_576),
    ...(c.unknown_chat_reply ? { unknownChatReply: c.unknown_chat_reply } : {}),
  };
}

// ── link codes (spec 08 ENG-042..045) ─────────────────────────────────────

const ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const CODE_TTL_MS = 300_000;

/**
 * Short single-use codes that link a chat account to a user: minted in the web app (or the
 * API), typed into the chat as `/link <code>`. Kept in memory, like Python: a restart only
 * means minting a new one. The link itself is stored (`identities`).
 */
export class LinkCodes {
  private readonly codes = new Map<string, { userId: string; expiresAt: number }>();
  private readonly now: () => number;

  constructor(now: () => number) {
    this.now = now;
  }

  mint(userId: string): { code: string; expiresAt: number } {
    const now = this.now();
    for (const [c, v] of this.codes) if (v.expiresAt <= now) this.codes.delete(c);
    let code: string;
    do code = Array.from({ length: 6 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
    while (this.codes.has(code));
    const expiresAt = now + CODE_TTL_MS;
    this.codes.set(code, { userId, expiresAt });
    return { code, expiresAt };
  }

  /** The user a code was minted for, once; undefined when unknown, used or expired. */
  consume(raw: string): string | undefined {
    const code = raw.trim().toUpperCase();
    const entry = this.codes.get(code);
    this.codes.delete(code);
    return entry && entry.expiresAt > this.now() ? entry.userId : undefined;
  }
}

export const LINK_CODES = token<LinkCodes>('link-codes');

const LinkCode = z.object({ code: z.string(), expiresAt: z.number().int(), howTo: z.string() });

const linkCodeRoutes: RouteModule = (router, services) => {
  router.add({
    method: 'POST', path: '/api/v2/auth/link-codes', scope: 'chat:send', status: 201, response: LinkCode,
    summary: 'A code that links a chat account (Telegram, Discord) to you: send /link <code> to the bot within 5 minutes',
    handler: ({ principal }) => {
      const { code, expiresAt } = services.get(LINK_CODES).mint(principal.userId);
      services.tryGet(SECURITY_EVENTS)?.append('identity.link_code_minted', { userId: principal.userId }, principal.id).catch(() => undefined);
      return { code, expiresAt, howTo: `Send /link ${code} to the bot within 5 minutes.` };
    },
  });
  if (services.get(CONFIG).get<boolean>('server.compat_v1') === false) return;
  router.add({
    method: 'POST', path: '/api/v1/identity/link-codes', scope: 'pairing:manage', summary: 'v1: a link code for the default user (spec 11 API-243)',
    response: z.object({ code: z.string(), expires_at: z.string() }),
    handler: () => {
      const user = services.get(CONFIG).get<string>('identity.default_user_id') || 'owner';
      const { code, expiresAt } = services.get(LINK_CODES).mint(user);
      return { code, expires_at: new Date(expiresAt).toISOString() };
    },
  });
};

// ── wiring a host from the service container ──────────────────────────────

/** What chat commands need, from whichever features are installed. */
export function commandServices(services: ServiceContainer): CommandServices {
  return {
    linksApply: async (type, ref, userId) => (await chainAnswer(services, type, ref)).principal?.userId === userId,
    redeemLinkCode: async (code, type, ref) => {
      const userId = services.get(LINK_CODES).consume(code);
      if (!userId) return undefined;
      await services.get(USERS).linkIdentity(type, ref, userId);
      services.tryGet(SECURITY_EVENTS)?.append('identity.linked', { channel: type, platformRef: ref, userId }).catch(() => undefined);
      return userId;
    },
    ...(services.has(NOTIFIER) ? { continueAlert: async (id: string, p: Principal) => services.get(NOTIFIER).continue(id, p, { wait: false }) } : {}),
    ...(services.has(HEARTBEAT) ? { heartbeatNote: async (text: string, p: Principal, source: string) => void (await services.get(HEARTBEAT).note(text, p, source)) } : {}),
    resolveApproval: (id, decision, p) => services.get(APPROVALS).resolve(id, decision, p),
  };
}

/** Who the auth chain says this sender is; `covered: false` when no entry is about the channel. */
async function chainAnswer(services: ServiceContainer, channelType: string, platformRef: string): Promise<{ covered: boolean; principal?: Principal }> {
  const auth = services.tryGet(AUTH);
  if (!auth || !channelConfigured(chainOf(services.get(CONFIG)), channelType)) return { covered: false };
  const principal = await auth.authenticate({ transport: 'channel', headers: {}, credentials: {}, channelType, platformRef });
  return principal ? { covered: true, principal } : { covered: true };
}

/** Everything a `ChannelHost` needs, from the running instance. */
export function hostDeps(services: ServiceContainer, adapter: ChannelAdapter, settings: () => ChannelSettings, logger: Logger): ChannelHostDeps {
  const config = services.get(CONFIG);
  const auth = services.tryGet(AUTH);
  const type = adapter.type;
  return {
    adapter, settings, logger,
    identify: (platformRef) => chainAnswer(services, type, platformRef),
    owner: (platformRef, role) => {
      const identity = { kind: 'channel_user' as const, id: `${type}:${platformRef}`, attributes: { channel: type, platform_ref: platformRef } };
      return auth
        ? auth.principalFor(identity, role)
        : PrincipalSchema.parse({ ...identity, userId: config.get<string>('identity.default_user_id') || 'owner', role, scopes: ['chat:send'], trust: 'trusted', memoryMode: 'private' });
    },
    send: (envelope, opts) => services.get(ENGINE).send(envelope, opts),
    open: (principal, opts) => services.get(INGRESS).open(principal, opts),
    cancel: (id) => services.get(HUB).requestCancel(id),
    store: services.get(CONVERSATIONS),
    // Remote too: the bot runs on one replica (a singleton), and its conversations may run on any.
    subscribeAll: (listener) => services.get(EVENT_BUS).subscribeAll(listener, { remote: true }),
    addAudience: (shows) => services.get(EVENT_BUS).addAudience(shows),
    ...(services.has(MEDIA) ? { media: services.get(MEDIA) } : {}),
    services: commandServices(services),
  };
}

/**
 * The shared part of every chat channel (ADR 0015): the `channels` config section and link
 * codes. Each platform (Telegram, Discord) is its own feature on top.
 */
export function channelsFeature(): Feature {
  return {
    name: 'channels',
    schema: registerChannelsSchema,
    plugin: {
      name: 'channels',
      requires: ['engine', 'server'],
      setup(ctx) {
        ctx.services.provide(LINK_CODES, (c) => new LinkCodes(() => c.get(CLOCK).now()));
        ctx.register(HTTP_ROUTES, 'link-codes', linkCodeRoutes);
      },
    },
  };
}
