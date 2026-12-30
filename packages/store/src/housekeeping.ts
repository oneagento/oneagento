import type { SessionKind } from '@oneagento/contracts';
import { registryKind } from '@oneagento/kernel';

/**
 * What a feature keeps for users and conversations, and how it cleans up (architecture 10 §6).
 * Memory, the scheduler, the notifier and the heartbeat register one each; a plugin that
 * stores per-user data registers its own so erasure reaches it.
 */
/** `retention`: the settings say so; somebody who keeps a copy on purpose need not follow. */
export type EraseReason = 'request' | 'retention';

export interface Housekeeper {
  /** Removes everything this feature keeps for a user. Returns how many records went. */
  eraseUser?(userId: string): Promise<number>;
  /** Removes what this feature keeps for one conversation. */
  eraseSession?(sessionId: string, reason: EraseReason): Promise<number>;
  /** Retention: removes what is older than the settings allow. */
  sweep?(now: number, settings: RetentionSettings): Promise<number>;
}

export const HOUSEKEEPERS = registryKind<Housekeeper>('housekeeper');

export interface RetentionSettings {
  /** Conversations of `conversationKinds` idle longer than this are erased; 0 = kept. */
  conversationDays: number;
  conversationKinds: SessionKind[];
  /** Conversations with no messages are removed after this (spec 08 ENG-110); 0 = off. */
  emptyConversationMinutes: number;
  events: { keep: number; days: number };
  inboxDays: number;
  jobsDays: number;
  notificationsDays: number;
  schedulesDays: number;
  sweepIntervalMs: number;
}

