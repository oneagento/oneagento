import { answerWithin, chunkText, escapeHtml, markdownToHtml } from '@oneagento/channels';
import type { ChannelAction, ChannelAdapter, ChannelHandlers, ChannelInbound, ChannelManifest, DeliveryTarget, InboundFile, RenderIntent } from '@oneagento/channels';
import { describeError } from '@oneagento/kernel';
import type { Logger } from '@oneagento/kernel';
import { kindOf } from '@oneagento/store';
import { TelegramError } from './api.ts';
import type { TelegramApi, TgFileRef, TgMessage, TgUpdate, TgUser } from './api.ts';

export interface TelegramAdapterOptions {
  api: TelegramApi;
  logger: Logger;
  /** Wait after a failed poll, doubled on each failure up to 30 s. */
  backoffMs: () => number;
  /** Shown in Telegram's command menu. */
  commands: { command: string; description: string }[];
  /** The token was refused: the channel cannot run until it is fixed. */
  onFatal?: (message: string) => void;
  /**
   * Webhook mode: Telegram posts updates to `url`, sending `secret` in the
   * X-Telegram-Bot-Api-Secret-Token header; the server hands them to `receive()`. Unset = long polling.
   */
  webhook?: { url: string; secret: string };
}

const ALLOWED_UPDATES = ['message', 'callback_query'];

/** Source text per message; leaves room for the HTML that Markdown turns into. */
const SOURCE_PIECE = 3800;
const MAX = 4096;
/** Telegram's limit for `sendPhoto`; larger images go as documents. */
const PHOTO_MAX = 10 * 1_048_576;
/** Bots may upload up to 50 MB; an MP4 within it goes with `sendVideo`, so it plays in the chat. */
const VIDEO_MAX = 50 * 1_048_576;

export const TELEGRAM_MANIFEST: ChannelManifest = {
  streaming: 'final_only', maxMessageLength: MAX, markup: 'html',
  attachmentsIn: ['image', 'audio', 'video', 'file'], attachmentsOut: ['image', 'audio', 'video', 'file'],
  typingIndicator: true, approvals: 'buttons',
};

async function sendHtml(api: TelegramApi, chatId: string, html: string, extra: Record<string, unknown> = {}): Promise<number> {
  const sent = await api.call<{ message_id: number }>('sendMessage', { chat_id: chatId, text: html, parse_mode: 'HTML', link_preview_options: { is_disabled: true }, ...extra });
  return sent.message_id;
}

/**
 * Markdown to a chat as HTML, in pieces of Telegram's size; plain text when Telegram cannot
 * read the markup, so nothing is lost (Python cut at 4096 and lost a message on a Markdown
 * error, CH-124). Also the alert sink's path (CH-125). Returns the last message's id.
 */
export async function sendMarkdown(api: TelegramApi, chatId: string, text: string): Promise<number | undefined> {
  let last: number | undefined;
  for (const piece of chunkText(text, SOURCE_PIECE)) {
    const html = markdownToHtml(piece);
    try {
      if (html.length > MAX) throw new TelegramError(400, 'message is too long after formatting');
      last = await sendHtml(api, chatId, html);
    } catch (err) {
      if (!(err instanceof TelegramError && err.code === 400 && !/chat not found|blocked|kicked/i.test(err.message))) throw err;
      for (const plain of chunkText(piece, MAX)) last = (await api.call<{ message_id: number }>('sendMessage', { chat_id: chatId, text: plain })).message_id;
    }
  }
  return last;
}

function nameOf(u: TgUser): string {
  return [u.first_name, u.last_name].filter(Boolean).join(' ') || (u.username ? `@${u.username}` : String(u.id));
}

/**
 * Telegram over long polling, or a webhook on the public listener (spec 10 §4.8). It translates updates into channel messages and
 * render intents into Bot API calls; the `ChannelHost` decides everything else.
 */
export class TelegramAdapter implements ChannelAdapter {
  readonly type = 'telegram';
  readonly manifest = TELEGRAM_MANIFEST;
  private readonly o: TelegramAdapterOptions;
  private abort?: AbortController;
  private loop?: Promise<void>;
  private offset = 0;
  private handlers?: ChannelHandlers;
  me?: TgUser;

  constructor(options: TelegramAdapterOptions) {
    this.o = options;
  }

  async start(handlers: ChannelHandlers): Promise<void> {
    const { api, logger, webhook } = this.o;
    this.me = await api.call<TgUser>('getMe');
    // Polling and a webhook exclude each other. Updates that waited meanwhile are kept either way.
    if (webhook) await api.call('setWebhook', { url: webhook.url, secret_token: webhook.secret, allowed_updates: ALLOWED_UPDATES });
    else await api.call('deleteWebhook', { drop_pending_updates: false });
    await api.call('setMyCommands', { commands: this.o.commands }).catch((err: unknown) => logger.warn('could not set the Telegram command menu', { error: describeError(err) }));
    logger.info(`telegram bot @${this.me.username ?? this.me.id} started (token ${api.tokenHint}, ${webhook ? `webhook ${webhook.url}` : 'long polling'})`);
    if (webhook) {
      this.handlers = handlers;
      return;
    }
    this.abort = new AbortController();
    this.loop = this.poll(handlers, this.abort.signal);
  }

  async stop(): Promise<void> {
    this.abort?.abort();
    await this.loop;
    this.loop = undefined;
    if (this.handlers) {
      this.handlers = undefined;
      // Telegram keeps what arrives meanwhile for the next start (webhook or polling).
      await this.o.api.call('deleteWebhook', { drop_pending_updates: false }, { timeoutMs: 5_000, retry: false })
        .catch((err: unknown) => this.o.logger.warn('could not remove the Telegram webhook', { error: describeError(err) }));
    }
  }

  /** Webhook mode: one update Telegram posted. False when this bot is not taking webhook updates. */
  async receive(update: TgUpdate): Promise<boolean> {
    const handlers = this.handlers;
    if (!handlers) return false;
    try {
      await this.handle(update, handlers);
    } catch (err) {
      // Answered anyway: Telegram would post it again and again; a repeat is dropped by its update id.
      this.o.logger.warn('a Telegram update could not be handled', { update: update.update_id, error: describeError(err) });
    }
    return true;
  }

  private async poll(handlers: ChannelHandlers, signal: AbortSignal): Promise<void> {
    const { api, logger } = this.o;
    let failures = 0;
    while (!signal.aborted) {
      let updates: TgUpdate[];
      try {
        updates = await api.call<TgUpdate[]>('getUpdates', { offset: this.offset, timeout: 30, allowed_updates: ALLOWED_UPDATES }, { signal, timeoutMs: 40_000, retry: false });
        if (failures > 0) logger.info('telegram polling recovered', { after: `${failures} failed attempt(s)` });
        failures = 0;
      } catch (err) {
        if (signal.aborted) return;
        if (err instanceof TelegramError && (err.code === 401 || err.code === 404)) {
          const message = `Telegram refused the bot token (${err.message}); check channels.telegram.bot_token`;
          logger.error(message);
          this.o.onFatal?.(message);
          return;
        }
        if (err instanceof TelegramError && err.code === 409) logger.warn('another process is reading this bot\'s updates (two instances with one token?)');
        else logger.warn('telegram poll failed', { error: describeError(err) });
        failures++;
        const wait = err instanceof TelegramError && err.retryAfter ? err.retryAfter * 1000 : Math.min(30_000, this.o.backoffMs() * 2 ** (failures - 1));
        // The abort listener is removed after each wait, so a long outage does not pile them up on the signal.
        await new Promise<void>((resolve) => {
          const stop = () => (clearTimeout(t), resolve());
          const t = setTimeout(() => (signal.removeEventListener('abort', stop), resolve()), wait);
          signal.addEventListener('abort', stop, { once: true });
        });
        continue;
      }
      for (const u of updates) {
        // Acknowledged by the next poll; an update redelivered after a crash lands once (inbox key).
        this.offset = Math.max(this.offset, u.update_id + 1);
        try {
          await this.handle(u, handlers);
        } catch (err) {
          logger.warn('a Telegram update could not be handled', { update: u.update_id, error: describeError(err) });
        }
      }
    }
  }

  private async handle(u: TgUpdate, handlers: ChannelHandlers): Promise<void> {
    if (u.callback_query) {
      const q = u.callback_query;
      await handlers.action({ actionId: q.id, chatId: String(q.message?.chat.id ?? q.from.id), senderId: String(q.from.id), messageRef: String(q.message?.message_id ?? ''), data: q.data ?? '' });
      return;
    }
    // Edits are not run again: Python treated an edit as a new message and repeated the turn.
    const m = u.message;
    if (!m?.from || m.from.is_bot) return;
    const inbound = this.inbound(u.update_id, m, m.from);
    if (inbound.text || inbound.files.length) await handlers.message(inbound);
  }

  private inbound(updateId: number, m: TgMessage, from: TgUser): ChannelInbound {
    return {
      updateId: `${this.me?.id ?? 0}:${updateId}`, chatId: String(m.chat.id), senderId: String(from.id), senderName: nameOf(from),
      isGroup: m.chat.type !== 'private', text: (m.text ?? m.caption ?? '').trim(), files: this.files(m),
    };
  }

  private files(m: TgMessage): InboundFile[] {
    const file = (ref: TgFileRef, filename: string, mime?: string): InboundFile => {
      const type = mime ?? ref.mime_type;
      return {
        kind: type ? kindOf(type) : 'file', filename, ...(type ? { mime: type } : {}), ...(ref.file_size !== undefined ? { size: ref.file_size } : {}),
        fetch: () => this.o.api.download(ref.file_id),
      };
    };
    const out: InboundFile[] = [];
    const photo = m.photo?.at(-1);
    if (photo) out.push(file(photo, `photo-${photo.file_unique_id}.jpg`, 'image/jpeg'));
    if (m.document) out.push(file(m.document, m.document.file_name ?? `document-${m.document.file_unique_id}`));
    if (m.voice) out.push(file(m.voice, `voice-${m.voice.file_unique_id}.ogg`, m.voice.mime_type ?? 'audio/ogg'));
    if (m.audio) out.push(file(m.audio, m.audio.file_name ?? `audio-${m.audio.file_unique_id}.mp3`, m.audio.mime_type ?? 'audio/mpeg'));
    if (m.video) out.push(file(m.video, m.video.file_name ?? `video-${m.video.file_unique_id}.mp4`, m.video.mime_type ?? 'video/mp4'));
    if (m.video_note) out.push(file(m.video_note, `video-note-${m.video_note.file_unique_id}.mp4`, 'video/mp4'));
    return out;
  }

  // ── outbound ─────────────────────────────────────────────────────────────

  private sendHtml(chatId: string, html: string, extra: Record<string, unknown> = {}): Promise<number> {
    return sendHtml(this.o.api, chatId, html, extra);
  }

  async deliver(target: DeliveryTarget, intent: RenderIntent): Promise<string | undefined> {
    const chatId = target.chatId;
    switch (intent.kind) {
      case 'typing':
        await this.o.api.call('sendChatAction', { chat_id: chatId, action: 'typing' }, { timeoutMs: 10_000, retry: false }).catch(() => undefined);
        return undefined;
      case 'text': {
        const id = await sendMarkdown(this.o.api, chatId, intent.text);
        return id === undefined ? undefined : String(id);
      }
      case 'progress':
        return String(await this.sendHtml(chatId, `<i>${escapeHtml(intent.text)}</i>`, { disable_notification: true }));
      case 'error':
        return String(await this.sendHtml(chatId, `❌ ${escapeHtml(intent.text)}`));
      case 'approval': {
        const expires = intent.expiresAt ? `\n${answerWithin(intent.expiresAt)}` : '';
        const html = `🔐 <b>Approval needed</b>: <code>${escapeHtml(intent.tool)}</code>\n<pre>${escapeHtml(intent.preview)}</pre>${expires}`;
        const data = (c: string) => `ap:${intent.approvalId}:${c}`;
        // Button data is limited to 64 bytes; a longer id is answered with the text commands.
        if (Buffer.byteLength(data('o')) > 64) return String(await this.sendHtml(chatId, `${html}\nReply <code>/approve ${escapeHtml(intent.approvalId)}</code> or <code>/deny ${escapeHtml(intent.approvalId)}</code>.`));
        const keyboard = { inline_keyboard: [[{ text: '✅ Once', callback_data: data('o') }, { text: '✅ This conversation', callback_data: data('s') }], [{ text: '⛔ Deny', callback_data: data('d') }]] };
        return String(await this.sendHtml(chatId, html, { reply_markup: keyboard }));
      }
      case 'file': {
        const data = await intent.load();
        if (!data) return undefined;
        const photo = intent.media === 'image' && data.byteLength <= PHOTO_MAX && /^image\/(jpeg|png|webp)$/.test(intent.mime);
        const video = intent.media === 'video' && data.byteLength <= VIDEO_MAX && intent.mime === 'video/mp4';
        // Bot API: sendVoice plays OGG/Opus as a voice note; sendAudio plays MP3 and M4A in the music player.
        const small = data.byteLength <= VIDEO_MAX;
        const voice = intent.media === 'audio' && small && intent.mime === 'audio/ogg';
        const audio = intent.media === 'audio' && small && /^audio\/(mpeg|mp4)$/.test(intent.mime);
        const [method, field] = photo ? ['sendPhoto', 'photo'] : video ? ['sendVideo', 'video'] : voice ? ['sendVoice', 'voice'] : audio ? ['sendAudio', 'audio'] : ['sendDocument', 'document'];
        const sent = await this.o.api.upload<{ message_id: number }>(method, { chat_id: chatId }, { field, filename: intent.filename, mime: intent.mime, data });
        return String(sent.message_id);
      }
    }
  }

  async edit(target: DeliveryTarget, messageRef: string, text: string): Promise<void> {
    await this.o.api.call('editMessageText', { chat_id: target.chatId, message_id: Number(messageRef), text: escapeHtml(text), parse_mode: 'HTML' });
  }

  async ack(action: ChannelAction, text?: string): Promise<void> {
    await this.o.api.call('answerCallbackQuery', { callback_query_id: action.actionId, ...(text ? { text } : {}) }).catch(() => undefined);
  }
}
