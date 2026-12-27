import { z } from 'zod';
import type { ChannelWatcher, WatchedMessage } from '@oneagento/channels';
import type { PolledSource, SourceContext, SourceDef } from '@oneagento/triggers';
import { cut, settingsOf, socialSource } from './social.ts';

/** Messages a source has not taken yet; beyond this the oldest are dropped (and logged). */
export const MAX_BUFFERED = 500;

interface Listener {
  source: string;
  chats: Set<string>;
  push(message: WatchedMessage): void;
}

/**
 * The chats the running telegram or discord sources watch, as one `ChannelWatcher` per chat
 * platform: the bot hands their messages over instead of answering them (spec 15 D-24 — one
 * client per token; Python's sources opened a second one on the bot's token).
 */
export class WatchHub {
  readonly channel: string;
  private readonly listeners = new Set<Listener>();

  constructor(channel: string) {
    this.channel = channel;
  }

  /** The watcher to register with `CHANNEL_WATCHERS`. */
  watcher(): ChannelWatcher {
    return {
      channel: this.channel,
      watches: (chatId) => [...this.listeners].some((l) => l.chats.has(chatId)),
      take: (message) => {
        for (const l of this.listeners) if (l.chats.has(message.chatId)) l.push(message);
      },
    };
  }

  add(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Watched chats and the sources watching them. */
  chats(): Map<string, string[]> {
    const out = new Map<string, string[]>();
    for (const l of this.listeners) for (const c of l.chats) out.set(c, [...(out.get(c) ?? []), l.source]);
    return out;
  }
}

const ChatSettings = (field: 'chat_ids' | 'channel_ids') =>
  z.looseObject({
    [field]: z.array(z.union([z.string().regex(/^-?\d+$/, 'a numeric id'), z.number().int()]).transform(String)).default([]).refine((ids) => ids.length > 0, `list at least one id in ${field}`),
    keywords: z.array(z.string()).default([]),
    include_files: z.boolean().default(true),
  });

/**
 * A telegram or discord source: messages in the listed chats, read through the agent's own
 * running bot (`channels.telegram` / `channels.discord`), as one event per poll. Messages are
 * the bot's to see: a Telegram bot in a group sees all messages only with privacy mode off
 * (@BotFather → /setprivacy → Disable) or as a group admin.
 */
export function watchSource(hub: WatchHub, botOn: () => string | undefined) {
  const field = hub.channel === 'telegram' ? 'chat_ids' : 'channel_ids';
  return (def: SourceDef, ctx: SourceContext): PolledSource => {
    const s = settingsOf(def, ChatSettings(field)) as { keywords: string[]; include_files: boolean } & Record<string, string[]>;
    const chats = new Set(s[field] ?? []);
    let buffer: WatchedMessage[] = [];
    let dropped = 0;
    let leave: (() => void) | undefined;
    const inner = socialSource(def, ctx, {
      seed: false,
      async start() {
        const off = botOn();
        if (off) ctx.logger.warn(`source '${def.name}' reads messages through the ${hub.channel} bot, which is not running: ${off}`, { source: def.name });
        leave = hub.add({
          source: def.name, chats,
          push: (m) => {
            buffer.push(m);
            if (buffer.length > MAX_BUFFERED) {
              buffer = buffer.slice(-MAX_BUFFERED);
              dropped++;
            }
          },
        });
      },
      async fetch() {
        const taken = buffer;
        buffer = [];
        if (dropped) {
          ctx.logger.warn('a chat source dropped its oldest messages: polls are too far apart for how busy the chats are', { source: def.name, dropped });
          dropped = 0;
        }
        return taken.map((m) => ({
          id: m.updateId, type: 'message', channel: m.channel, chat_id: m.chatId, author: m.senderName ?? m.senderId, author_id: m.senderId, is_group: m.isGroup,
          text: cut(m.text, 2000), ...(s.include_files && m.files.length ? { files: m.files } : {}), timestamp: new Date(m.at).toISOString(),
        }));
      },
      async stop() {
        leave?.();
        leave = undefined;
      },
    });
    return inner;
  };
}
