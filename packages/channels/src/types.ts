import type { MediaKind } from '@oneagento/contracts';

/** What a chat platform can show; the renderer and the host follow it (architecture 08 §4). */
export interface ChannelManifest {
  /** `final_only`: one message per answer (with a typing indicator meanwhile). */
  streaming: 'final_only' | 'edit_message' | 'deltas';
  maxMessageLength: number;
  markup: 'html' | 'markdown' | 'plain';
  attachmentsIn: MediaKind[];
  attachmentsOut: MediaKind[];
  typingIndicator: boolean;
  approvals: 'buttons' | 'text' | 'none';
}

/** Where a conversation's messages go: a chat on the platform. */
export interface DeliveryTarget {
  chatId: string;
  /** Answer in place of this input (the platform's handle, e.g. a Discord interaction token); only for a command's reply. */
  replyRef?: string;
}

/** A file attached to an incoming message; its bytes are fetched only if it is accepted. */
export interface InboundFile {
  kind: MediaKind;
  filename: string;
  mime?: string;
  size?: number;
  fetch(): Promise<Uint8Array>;
}

/** One incoming message, already translated from the platform. */
export interface ChannelInbound {
  /** Unique per message on this bot: makes a redelivered update land once. */
  updateId: string;
  chatId: string;
  senderId: string;
  senderName?: string;
  isGroup: boolean;
  text: string;
  files: InboundFile[];
  /**
   * The platform waits for an answer to this input (a Discord slash command): the command's
   * reply goes to it, and `dismiss` withdraws it when the sender is not answered.
   */
  replyRef?: string;
}

/** A button press (approvals). */
export interface ChannelAction {
  actionId: string;
  chatId: string;
  senderId: string;
  /** The message the button was on. */
  messageRef: string;
  data: string;
}

export type ApprovalChoice = 'approve_once' | 'approve_session' | 'deny';

/** What to show, independent of the platform; the adapter decides how. */
export type RenderIntent =
  | { kind: 'text'; text: string }
  | { kind: 'progress'; text: string }
  | { kind: 'typing' }
  | { kind: 'error'; text: string }
  | { kind: 'approval'; approvalId: string; tool: string; preview: string; expiresAt?: number }
  | { kind: 'file'; mediaId: string; media: MediaKind; filename: string; mime: string; load: () => Promise<Uint8Array | undefined> };

export interface ChannelHandlers {
  message(m: ChannelInbound): Promise<void>;
  action(a: ChannelAction): Promise<void>;
}

/**
 * A chat platform. It only translates: everything that decides (who may speak, which
 * conversation, commands, rendering) is in the `ChannelHost` (ADR 0015 §1).
 */
export interface ChannelAdapter {
  readonly type: string;
  readonly manifest: ChannelManifest;
  /** Connects and starts calling the handlers. Resolves once receiving has started. */
  start(handlers: ChannelHandlers): Promise<void>;
  stop(): Promise<void>;
  /** Shows one intent in a chat. Returns a reference to the message it sent, if any. */
  deliver(target: DeliveryTarget, intent: RenderIntent): Promise<string | undefined>;
  /** Replaces a message's text (and removes its buttons). */
  edit(target: DeliveryTarget, messageRef: string, text: string): Promise<void>;
  /**
   * Answers a button press, with a short notice. `done`: the press worked (the prompt is about
   * to be edited to show it, so a platform may stay quiet); `refused`: it did not, say why.
   */
  ack(action: ChannelAction, text?: string, outcome?: 'done' | 'refused'): Promise<void>;
  /** Withdraws the platform's pending answer to an input with a `replyRef` that gets none. */
  dismiss?(m: ChannelInbound): Promise<void>;
}
