import { registryKind } from '@oneagento/kernel';

/** A message in a chat a watcher took, as plain data (spec 15 D-24). */
export interface WatchedMessage {
  /** `telegram`, `discord`. */
  channel: string;
  /** Unique per platform message; a repeat after a crash has the same id. */
  updateId: string;
  chatId: string;
  senderId: string;
  senderName?: string;
  isGroup: boolean;
  text: string;
  files: { kind: string; filename: string; mime?: string; size?: number }[];
  at: number;
}

/**
 * Watches chats through a running chat bot, so one token has one connection (fixes spec 15
 * D-24: Python's inbound Telegram/Discord sources opened a second client on the bot's token).
 * A watched chat is a feed, not a conversation: its messages go to the watcher, and the bot
 * does not answer them. Plugins add one with `ctx.register(CHANNEL_WATCHERS, name, watcher)`.
 */
export interface ChannelWatcher {
  channel: string;
  watches(chatId: string): boolean;
  take(message: WatchedMessage): void;
}

export const CHANNEL_WATCHERS = registryKind<ChannelWatcher>('channel-watcher');
