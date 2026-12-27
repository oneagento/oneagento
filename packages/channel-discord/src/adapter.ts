import { answerWithin, chunkText } from '@oneagento/channels';
import type { ChannelAction, ChannelAdapter, ChannelHandlers, ChannelInbound, ChannelManifest, DeliveryTarget, InboundFile, RenderIntent } from '@oneagento/channels';
import { describeError } from '@oneagento/kernel';
import type { Logger } from '@oneagento/kernel';
import { kindOf } from '@oneagento/store';
import type { DcInteraction, DcMessage, DcUser, DiscordApi } from './api.ts';
import { DiscordGateway } from './gateway.ts';
import type { ReadyInfo } from './gateway.ts';

export interface DiscordAdapterOptions {
  api: DiscordApi;
  logger: Logger;
  /** Servers the bot answers in (live); empty = all. When set, direct messages are ignored (CH-133)… */
  guildIds: () => string[];
  /** …unless this says to take them anyway (`channels.discord.allow_dms`, spec 10 D-17). */
  allowDms?: () => boolean;
  onFatal?: (message: string) => void;
  backoffMs?: () => number;
  intents?: number;
  /** Put in Discord's `/` menu at start; typed as text they work as well. */
  commands?: SlashCommand[];
}

/** One entry of the bot's `/` menu. */
export interface SlashCommand {
  name: string;
  description: string;
  arg?: { name: string; description: string };
}

/** Interaction types: a slash command, a button press. */
const APPLICATION_COMMAND = 2;
const COMPONENT = 3;
/** Callback types: "thinking…" now, the answer later; a button press acknowledged without a reply. */
const DEFERRED_REPLY = 5;
const DEFERRED_UPDATE = 6;

/** The menu as Discord stores it: chat-input commands, in servers and in the bot's direct messages. */
function menuOf(commands: SlashCommand[]): Record<string, unknown>[] {
  return commands.map((c) => ({
    name: c.name, type: 1, description: c.description.slice(0, 100), contexts: [0, 1], integration_types: [0],
    options: c.arg ? [{ type: 3, name: c.arg.name, description: c.arg.description.slice(0, 100), required: true }] : [],
  }));
}

/** What decides whether the stored menu needs replacing. */
const menuKey = (menu: Record<string, unknown>[]): string =>
  JSON.stringify(menu.map((m) => [m.name, m.description, ((m.options as { name: string; description: string; required?: boolean }[] | undefined) ?? []).map((o) => [o.name, o.description, Boolean(o.required)])]).sort());

/** Discord's limit is 2000 characters; pieces leave room for a closing code fence. */
const PIECE = 1900;
const MAX = 2000;
/** What a bot may upload to a server without boosts. */
export const UPLOAD_MAX = 10 * 1_048_576;
/** Message flag: no push notification (progress lines). */
const SUPPRESS_NOTIFICATIONS = 1 << 12;
/** Message flag: only the person who pressed the button sees it. */
const EPHEMERAL = 1 << 6;
/** Plain and reply messages; joins, pins, boosts and the like are not things to answer. */
const CHAT_TYPES = new Set([0, 19]);
/** No @everyone, roles or users pinged by what the agent writes. */
const NO_PINGS = { parse: [] as string[] };

export const DISCORD_MANIFEST: ChannelManifest = {
  streaming: 'final_only', maxMessageLength: MAX, markup: 'markdown',
  attachmentsIn: ['image', 'audio', 'video', 'file'], attachmentsOut: ['image', 'audio', 'video', 'file'],
  typingIndicator: true, approvals: 'buttons',
};

/** Text shown as is: Discord's Markdown characters escaped. */
export function escapeMarkdown(text: string): string {
  return text.replace(/([\\*_~`|])/g, '\\$1').replace(/^([>#-])/gm, '\\$1');
}

/** Text the agent wrote (already Markdown) to a channel, in pieces; returns the last message's id (CH-138). */
export async function sendText(api: DiscordApi, channelId: string, text: string, extra: Record<string, unknown> = {}): Promise<string | undefined> {
  let last: string | undefined;
  for (const piece of chunkText(text, PIECE)) {
    last = (await api.call<{ id: string }>('POST', `/channels/${channelId}/messages`, { content: piece, allowed_mentions: NO_PINGS, ...extra })).id;
  }
  return last;
}

const nameOf = (u: DcUser) => u.global_name || u.username;

/**
 * Discord over the gateway (spec 10 §4.9, ADR 0016). Translates gateway events into channel
 * messages and render intents into REST calls; the `ChannelHost` decides everything else.
 */
export class DiscordAdapter implements ChannelAdapter {
  readonly type = 'discord';
  readonly manifest = DISCORD_MANIFEST;
  private readonly o: DiscordAdapterOptions;
  private gateway?: DiscordGateway;
  me?: DcUser;
  private applicationId = '';

  constructor(options: DiscordAdapterOptions) {
    this.o = options;
  }

  async start(handlers: ChannelHandlers): Promise<void> {
    const { api, logger } = this.o;
    const gateway = new DiscordGateway({
      api, logger, ...(this.o.intents !== undefined ? { intents: this.o.intents } : {}), ...(this.o.backoffMs ? { backoffMs: this.o.backoffMs } : {}),
      onDispatch: (type, data) => this.handle(type, data, handlers),
      onFatal: (message) => this.o.onFatal?.(message),
    });
    this.gateway = gateway;
    const ready: ReadyInfo = await gateway.start();
    this.me = ready.user;
    this.applicationId = ready.applicationId;
    if (this.o.commands?.length) await this.registerCommands(this.o.commands).catch((err: unknown) => logger.warn('could not set the Discord command menu', { error: describeError(err) }));
    logger.info(`discord bot ${ready.user.username} started (token ${api.tokenHint})`);
  }

  /** Replaces the bot's global `/` menu, only when it differs (creating commands is rate limited per day). */
  private async registerCommands(commands: SlashCommand[]): Promise<void> {
    const path = `/applications/${this.applicationId}/commands`;
    const menu = menuOf(commands);
    const stored = await this.o.api.call<Record<string, unknown>[]>('GET', path);
    if (menuKey(stored) === menuKey(menu)) return;
    await this.o.api.call('PUT', path, menu);
    this.o.logger.info('discord command menu updated', { commands: commands.length });
  }

  async stop(): Promise<void> {
    await this.gateway?.stop();
    this.gateway = undefined;
  }

  private async handle(type: string, data: unknown, handlers: ChannelHandlers): Promise<void> {
    if (type === 'MESSAGE_CREATE') {
      const inbound = this.inbound(data as DcMessage);
      if (inbound) await handlers.message(inbound);
    } else if (type === 'INTERACTION_CREATE') {
      const i = data as DcInteraction;
      const sender = i.member?.user ?? i.user;
      if (i.type === APPLICATION_COMMAND && i.data?.name && sender && i.channel_id) {
        if (!this.answersIn(i.guild_id)) return; // as for messages: not here
        // Discord needs an answer within 3 s: "thinking…", seen only by the sender, replaced by the command's reply.
        try {
          await this.o.api.call('POST', `/interactions/${i.id}/${i.token}/callback`, { type: DEFERRED_REPLY, data: { flags: EPHEMERAL } });
        } catch (err) {
          // Too late (over 3 s) or already answered: there is nothing left to reply to.
          this.o.logger.warn(`could not answer the Discord command /${i.data.name}`, { error: describeError(err) });
          return;
        }
        const arg = i.data.options?.find((o) => o.value !== undefined)?.value;
        await handlers.message({
          updateId: `${this.me?.id ?? 0}:${i.id}`, chatId: i.channel_id, senderId: sender.id, senderName: nameOf(sender), isGroup: Boolean(i.guild_id),
          text: `/${i.data.name}${arg !== undefined ? ` ${String(arg)}` : ''}`, files: [], replyRef: i.token,
        });
        return;
      }
      if (i.type !== COMPONENT || !i.data?.custom_id) return;
      // Answered at once (Discord allows 3 s); the decision shows when the host edits the message.
      await this.o.api.call('POST', `/interactions/${i.id}/${i.token}/callback`, { type: DEFERRED_UPDATE }).catch((err: unknown) => this.o.logger.warn('could not answer a Discord button press', { error: String(err) }));
      if (!sender || !i.channel_id) return;
      await handlers.action({ actionId: `${i.id}:${i.token}`, chatId: i.channel_id, senderId: sender.id, messageRef: i.message?.id ?? '', data: i.data.custom_id });
    }
  }

  /** A slash command's reply: in place of "thinking…", the rest as more notes only the sender sees. */
  private async reply(token: string, text: string): Promise<string | undefined> {
    const [first = '', ...rest] = chunkText(text, PIECE);
    const sent = await this.o.api.call<{ id: string }>('PATCH', `/webhooks/${this.applicationId}/${token}/messages/@original`, { content: first, allowed_mentions: NO_PINGS });
    for (const piece of rest) await this.o.api.call('POST', `/webhooks/${this.applicationId}/${token}`, { content: piece, flags: EPHEMERAL, allowed_mentions: NO_PINGS });
    return sent.id;
  }

  async dismiss(m: ChannelInbound): Promise<void> {
    if (m.replyRef) await this.o.api.call('DELETE', `/webhooks/${this.applicationId}/${m.replyRef}/messages/@original`, undefined, { retry: false });
  }

  /** CH-133: listed servers only when a list is set; direct messages then only with allow_dms (spec 10 D-17). */
  private answersIn(guildId: string | undefined): boolean {
    const guilds = this.o.guildIds();
    if (!guilds.length) return true;
    return guildId ? guilds.includes(guildId) : this.o.allowDms?.() === true;
  }

  /** CH-133: not from bots (itself included) or webhooks; only chat messages; only listed servers when a list is set. */
  private inbound(m: DcMessage): ChannelInbound | undefined {
    if (m.author.bot || m.webhook_id || !CHAT_TYPES.has(m.type)) return undefined;
    if (!this.answersIn(m.guild_id)) return undefined;
    // A mention of the bot is how people address it in a server; it is not part of the request.
    const text = (this.me ? m.content.replaceAll(`<@${this.me.id}>`, '').replaceAll(`<@!${this.me.id}>`, '') : m.content).trim();
    const files = (m.attachments ?? []).map((a): InboundFile => ({
      kind: a.content_type ? kindOf(a.content_type) : 'file', filename: a.filename, ...(a.content_type ? { mime: a.content_type } : {}), size: a.size,
      fetch: () => this.o.api.download(a.url),
    }));
    if (!text && !files.length) return undefined;
    return { updateId: `${this.me?.id ?? 0}:${m.id}`, chatId: m.channel_id, senderId: m.author.id, senderName: nameOf(m.author), isGroup: Boolean(m.guild_id), text, files };
  }

  // ── outbound ─────────────────────────────────────────────────────────────

  private post(channelId: string, body: Record<string, unknown>): Promise<string> {
    return this.o.api.call<{ id: string }>('POST', `/channels/${channelId}/messages`, { allowed_mentions: NO_PINGS, ...body }).then((m) => m.id);
  }

  async deliver(target: DeliveryTarget, intent: RenderIntent): Promise<string | undefined> {
    const chat = target.chatId;
    if (target.replyRef && (intent.kind === 'text' || intent.kind === 'error')) return this.reply(target.replyRef, intent.kind === 'error' ? `❌ ${intent.text}` : intent.text);
    switch (intent.kind) {
      case 'typing':
        await this.o.api.call('POST', `/channels/${chat}/typing`, undefined, { timeoutMs: 10_000, retry: false }).catch(() => undefined);
        return undefined;
      case 'text':
        return sendText(this.o.api, chat, intent.text);
      case 'progress':
        return this.post(chat, { content: `-# ${escapeMarkdown(intent.text)}`, flags: SUPPRESS_NOTIFICATIONS });
      case 'error':
        return this.post(chat, { content: `❌ ${escapeMarkdown(intent.text)}`.slice(0, MAX) });
      case 'approval': {
        const expires = intent.expiresAt ? `\n${answerWithin(intent.expiresAt)}` : '';
        // A fence inside the preview would end the code block early.
        const preview = intent.preview.replaceAll('```', '`​``').slice(0, 1500);
        const content = `🔐 **Approval needed**: \`${intent.tool.replaceAll('`', '')}\`\n\`\`\`\n${preview}\n\`\`\`${expires}`;
        const id = (c: string) => `ap:${intent.approvalId}:${c}`;
        // custom_id is limited to 100 characters; a longer id is answered with the text commands.
        if (id('o').length > 100) return this.post(chat, { content: `${content}\nReply \`/approve ${intent.approvalId}\` or \`/deny ${intent.approvalId}\`.` });
        const components = [{
          type: 1,
          components: [
            { type: 2, style: 3, label: 'Once', emoji: { name: '✅' }, custom_id: id('o') },
            { type: 2, style: 1, label: 'This conversation', emoji: { name: '✅' }, custom_id: id('s') },
            { type: 2, style: 4, label: 'Deny', emoji: { name: '⛔' }, custom_id: id('d') },
          ],
        }];
        return this.post(chat, { content, components });
      }
      case 'file': {
        const data = await intent.load();
        if (!data) return undefined;
        if (data.byteLength > UPLOAD_MAX) {
          return this.post(chat, { content: `❌ ${escapeMarkdown(intent.filename)} is too large for Discord (${(data.byteLength / 1_048_576).toFixed(1)} MB; the limit is 10 MB).` });
        }
        const sent = await this.o.api.upload<{ id: string }>(`/channels/${chat}/messages`, { allowed_mentions: NO_PINGS }, { filename: intent.filename, mime: intent.mime, data });
        return sent.id;
      }
    }
  }

  async edit(target: DeliveryTarget, messageRef: string, text: string): Promise<void> {
    await this.o.api.call('PATCH', `/channels/${target.chatId}/messages/${messageRef}`, { content: escapeMarkdown(text).slice(0, MAX), components: [] });
  }

  async ack(action: ChannelAction, text?: string, outcome?: 'done' | 'refused'): Promise<void> {
    // A press that worked shows in the edited prompt; a note only the presser sees is for refusals.
    if (!text || outcome === 'done' || !this.applicationId) return;
    const token = action.actionId.slice(action.actionId.indexOf(':') + 1);
    await this.o.api.call('POST', `/webhooks/${this.applicationId}/${token}`, { content: text, flags: EPHEMERAL }).catch(() => undefined);
  }
}
