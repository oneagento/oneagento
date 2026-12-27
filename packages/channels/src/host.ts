import { hasScope } from '@oneagento/contracts';
import type { ContentPart, EngineEvent, InboundEnvelope, Principal, Session } from '@oneagento/contracts';
import { describeError } from '@oneagento/kernel';
import type { Logger } from '@oneagento/kernel';
import type { MediaItem } from '@oneagento/store';
import { CommandRouter, parseCommand } from './commands.ts';
import type { ChatControl, CommandServices } from './commands.ts';
import { DECISION_TEXT, endsTurn, render } from './render.ts';
import type { ApprovalChoice, ChannelAction, ChannelAdapter, ChannelInbound, DeliveryTarget, RenderIntent } from './types.ts';
import type { ChannelWatcher } from './watchers.ts';

export interface ChannelSettings {
  /** Chat or sender ids allowed when no auth chain entry covers the channel; `all` = anyone. */
  allowed: string[];
  /** `per_user`: one conversation per person per chat; `per_chat`: one per chat (D-CHANNEL-SESSION). */
  sessionScope: 'per_user' | 'per_chat';
  /** Role of an allowed chat when the channel's own list decides (it speaks as the owner). */
  role: string;
  showToolCalls: boolean;
  maxFileBytes: number;
  /** `hint`: a chat that may not use the bot is told its id once an hour, so the owner can list it. Default `silent`. */
  unknownChatReply?: 'silent' | 'hint';
}

/** The chain's answer: `covered: false` = no `channel_allowlist` entry for this channel. */
export type Identification = { covered: false } | { covered: true; principal?: Principal };

export interface ChannelHostDeps {
  adapter: ChannelAdapter;
  settings: () => ChannelSettings;
  identify(platformRef: string): Promise<Identification>;
  /** The instance owner, speaking from this platform identity with this role. */
  owner(platformRef: string, role: string): Principal;
  send(envelope: InboundEnvelope): Promise<{ sessionId: string }>;
  open(principal: Principal, opts: { title?: string; surface?: string }): Promise<Session>;
  cancel(sessionId: string): Promise<boolean>;
  store: {
    bindSession(surface: string, ownerUserId: string, key: string, sessionId: string): Promise<void>;
    boundSession(surface: string, ownerUserId: string, key: string): Promise<Session | undefined>;
    surfaceBindings(surface: string): Promise<{ ownerUserId: string; key: string; sessionId: string }[]>;
  };
  subscribeAll(listener: (event: EngineEvent) => void): () => void;
  /** Tells the engine which conversations this channel shows to people. */
  addAudience?(shows: (sessionId: string) => boolean): () => void;
  media?: {
    put(input: { data: Uint8Array; filename: string; mime?: string; ownerUserId: string; sessionId?: string; direction: 'inbound' }): Promise<MediaItem>;
    get(id: string): Promise<MediaItem | undefined>;
    bytes(id: string): Promise<Uint8Array | undefined>;
  };
  commands?: CommandRouter;
  services: CommandServices;
  logger: Logger;
  /** Sources watching chats of this bot (CHANNEL_WATCHERS); a watched chat is not chatted with. */
  watchers?: () => readonly ChannelWatcher[];
  now?: () => number;
  /** Chat bindings kept in memory before the least recently used is let go (spec 10 D-19). Default 5000. */
  maxTrackedChats?: number;
}

const TYPING_EVERY_MS = 4_500;
const TYPING_MAX_MS = 10 * 60_000;
const HINT_EVERY_MS = 60 * 60_000;
const MAX_HINTED = 1000;

/** The chat a binding key belongs to: `<chat>` or `<chat>:<sender>`. */
export function chatOfKey(key: string): string {
  const i = key.indexOf(':');
  return i < 0 ? key : key.slice(0, i);
}

/**
 * Runs one chat channel: who is speaking, which conversation, commands, and what the agent
 * says back (ADR 0015). Shared by every chat platform; the adapter only translates.
 */
export class ChannelHost {
  private readonly deps: ChannelHostDeps;
  private readonly router: CommandRouter;
  /** Conversation → the chat it shows in. Loaded from bindings at start (D2). */
  private readonly targets = new Map<string, DeliveryTarget>();
  /** Chat binding (owner + key) → its conversation, so a rebind can let go of the old one. */
  private readonly bound = new Map<string, string>();
  private readonly typing = new Map<string, { timer: ReturnType<typeof setInterval>; until: number }>();
  private readonly approvals = new Map<string, { target: DeliveryTarget; ref: string; tool: string }>();
  private readonly queues = new Map<string, Promise<void>>();
  /** Files already sent: one can appear in a tool result and again in the answer. */
  private readonly sentFiles = new Set<string>();
  /** Chat → when it was last told its id, so a stranger cannot make the bot spam. */
  private readonly hinted = new Map<string, number>();
  private unsubscribe?: () => void;
  private leave?: () => void;

  constructor(deps: ChannelHostDeps) {
    this.deps = deps;
    this.router = deps.commands ?? new CommandRouter();
  }

  get type(): string {
    return this.deps.adapter.type;
  }

  async start(): Promise<void> {
    for (const b of await this.deps.store.surfaceBindings(this.type)) this.track(b.ownerUserId, b.key, b.sessionId, { chatId: chatOfKey(b.key) });
    this.unsubscribe = this.deps.subscribeAll((e) => this.onEvent(e));
    await this.deps.adapter.start({ message: (m) => this.message(m), action: (a) => this.action(a) });
    // Only once the bot runs: until then, what it would show reaches nobody.
    this.leave = this.deps.addAudience?.((sessionId) => this.targets.has(sessionId));
  }

  async stop(): Promise<void> {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.leave?.();
    this.leave = undefined;
    for (const t of this.typing.values()) clearInterval(t.timer);
    this.typing.clear();
    await this.deps.adapter.stop();
    await Promise.allSettled([...this.queues.values()]);
  }

  /** Who is speaking, or undefined when they may not (ADR 0015 §3). */
  async speaker(m: { chatId: string; senderId: string }): Promise<Principal | undefined> {
    const s = this.deps.settings();
    const ref = s.sessionScope === 'per_chat' ? m.chatId : m.senderId;
    const chain = await this.deps.identify(ref);
    if (chain.covered) return chain.principal && hasScope(chain.principal, 'chat:send') ? chain.principal : undefined;
    const open = s.allowed.some((a) => a.trim().toLowerCase() === 'all');
    if (open || s.allowed.includes(m.chatId) || s.allowed.includes(m.senderId)) return this.deps.owner(ref, s.role);
    return undefined;
  }

  /** How many chat bindings and conversations are held in memory (spec 10 D-19). */
  tracked(): { chats: number; conversations: number } {
    return { chats: this.bound.size, conversations: this.targets.size };
  }

  /**
   * Points a chat binding at a conversation. The conversation it had before stops showing in
   * the chat (unless another binding still uses it): a late answer from it after /new or
   * /continue does not land in the middle of the new one (TST-0754).
   * The maps are a cache of the stored bindings, kept in least-recently-used order and capped
   * (spec 10 D-19): a chat that was let go is tracked again by its next message.
   */
  private track(ownerUserId: string, key: string, sessionId: string, target: DeliveryTarget): void {
    const id = `${ownerUserId}\n${key}`;
    const previous = this.bound.get(id);
    this.bound.delete(id);
    this.bound.set(id, sessionId);
    this.targets.set(sessionId, target);
    if (previous && previous !== sessionId) this.release(previous);
    const max = this.deps.maxTrackedChats ?? 5000;
    while (this.bound.size > max) {
      const [oldest, old] = this.bound.entries().next().value as [string, string];
      this.bound.delete(oldest);
      this.release(old);
    }
  }

  /** Stops showing a conversation in its chat once no binding uses it. */
  private release(sessionId: string): void {
    for (const s of this.bound.values()) if (s === sessionId) return;
    this.targets.delete(sessionId);
    this.stopTyping(sessionId);
  }

  /** A closed conversation is not shown anywhere any more; the chat's next message opens a new one. */
  private untrack(sessionId: string): void {
    for (const [id, s] of this.bound) if (s === sessionId) this.bound.delete(id);
    this.release(sessionId);
  }

  private key(m: { chatId: string; senderId: string }): string {
    return this.deps.settings().sessionScope === 'per_chat' ? m.chatId : `${m.chatId}:${m.senderId}`;
  }

  private control(principal: Principal, target: DeliveryTarget, key: string, title?: string): ChatControl {
    const bind = async (sessionId: string) => {
      this.track(principal.userId, key, sessionId, target);
      await this.deps.store.bindSession(this.type, principal.userId, key, sessionId);
    };
    return {
      current: async () => {
        const s = await this.deps.store.boundSession(this.type, principal.userId, key);
        return s && s.state !== 'closed' ? s.id : undefined;
      },
      startNew: async () => {
        const session = await this.deps.open(principal, { surface: this.type, ...(title ? { title } : {}) });
        await bind(session.id);
        return session.id;
      },
      bindTo: bind,
      cancel: (id) => this.deps.cancel(id),
    };
  }

  async message(m: ChannelInbound): Promise<void> {
    const watchers = (this.deps.watchers?.() ?? []).filter((w) => w.channel === this.type && w.watches(m.chatId));
    if (watchers.length) {
      const watched = {
        channel: this.type, updateId: m.updateId, chatId: m.chatId, senderId: m.senderId, ...(m.senderName ? { senderName: m.senderName } : {}), isGroup: m.isGroup, text: m.text,
        files: m.files.map((f) => ({ kind: f.kind, filename: f.filename, ...(f.mime ? { mime: f.mime } : {}), ...(f.size !== undefined ? { size: f.size } : {}) })), at: this.deps.now?.() ?? Date.now(),
      };
      for (const w of watchers) {
        try {
          w.take(watched);
        } catch (err) {
          this.deps.logger.warn('a chat watcher failed', { chat: m.chatId, error: describeError(err) });
        }
      }
      return;
    }
    const principal = await this.speaker(m);
    if (!principal) return this.stranger(m);
    const target: DeliveryTarget = { chatId: m.chatId };
    const key = this.key(m);
    const text = m.text.trim();
    const parsed = parseCommand(text);
    const command = parsed ? this.router.find(parsed.name) : undefined;
    const chat = this.control(principal, target, key, titleOf(text));
    if (parsed && command) {
      let reply: string;
      try {
        reply = await this.router.run(command, { channelType: this.type, principal, target, senderId: m.senderId, args: parsed.args, chat, services: this.deps.services });
      } catch (err) {
        this.deps.logger.warn(`/${command.name} failed`, { error: describeError(err) });
        reply = `/${command.name} failed: ${describeError(err)}`;
      }
      await this.say(m.replyRef ? { ...target, replyRef: m.replyRef } : target, { kind: 'text', text: reply });
      return;
    }
    // Only commands are answered in place; anything else goes to the conversation as usual.
    await this.dismiss(m);

    try {
      const current = await chat.current();
      // Refreshes the binding in memory (it may have been let go, or moved elsewhere meanwhile).
      if (current) this.track(principal.userId, key, current, target);
      const sessionId = current ?? (await chat.startNew());
      const content: ContentPart[] = text ? [{ type: 'text', text }] : [];
      content.push(...(await this.accept(m, principal, sessionId, target)));
      if (!content.length) return;
      await this.deps.send({
        surface: this.type, principal, target: { sessionId, platformRef: m.senderId }, content, idempotencyKey: `${this.type}:${m.updateId}`,
        ...(m.isGroup && m.senderName ? { author: { kind: 'human' as const, displayName: m.senderName.slice(0, 100) } } : {}),
      });
    } catch (err) {
      this.deps.logger.warn(`a ${this.type} message could not be delivered`, { chat: m.chatId, error: describeError(err) });
      await this.say(target, { kind: 'error', text: describeError(err) });
    }
  }

  /** Stores the files the platform and the settings accept; says why any other is left out. */
  private async accept(m: ChannelInbound, principal: Principal, sessionId: string, target: DeliveryTarget): Promise<ContentPart[]> {
    const parts: ContentPart[] = [];
    const { manifest } = this.deps.adapter;
    const max = this.deps.settings().maxFileBytes;
    for (const f of m.files) {
      if (!this.deps.media || !manifest.attachmentsIn.includes(f.kind)) {
        await this.say(target, { kind: 'error', text: `${f.filename} was not passed on: ${f.kind} files are not accepted here.` });
        continue;
      }
      if (f.size !== undefined && f.size > max) {
        await this.say(target, { kind: 'error', text: `${f.filename} is too large (${mb(f.size)}; the limit is ${mb(max)}).` });
        continue;
      }
      try {
        const data = await f.fetch();
        if (data.byteLength > max) throw new Error(`it is too large (${mb(data.byteLength)}; the limit is ${mb(max)})`);
        const item = await this.deps.media.put({ data, filename: f.filename, ...(f.mime ? { mime: f.mime } : {}), ownerUserId: principal.userId, sessionId, direction: 'inbound' });
        parts.push({ type: 'media', mediaId: item.id, mime: item.mime, kind: item.kind, filename: item.filename, size: item.size, inline: item.kind === 'image' });
      } catch (err) {
        await this.say(target, { kind: 'error', text: `${f.filename} could not be received: ${describeError(err)}` });
      }
    }
    return parts;
  }

  async action(a: ChannelAction): Promise<void> {
    const m = /^ap:([^:]+):([osd])$/.exec(a.data);
    if (!m) return this.deps.adapter.ack(a);
    const principal = await this.speaker(a);
    if (!principal) return this.deps.adapter.ack(a, 'You may not answer this.', 'refused');
    const decision: ApprovalChoice = m[2] === 'o' ? 'approve_once' : m[2] === 's' ? 'approve_session' : 'deny';
    if (!this.deps.services.resolveApproval) return this.deps.adapter.ack(a, 'Approvals are not available.', 'refused');
    try {
      await this.deps.services.resolveApproval(m[1] ?? '', decision, principal);
      await this.deps.adapter.ack(a, DECISION_TEXT[decision], 'done');
    } catch (err) {
      await this.deps.adapter.ack(a, describeError(err).slice(0, 190), 'refused');
    }
  }

  /**
   * A message from a chat that may not use the bot. Silent by default (nothing tells a stranger
   * the bot is there); with `unknown_chat_reply: hint` the chat is told its id, at most once an
   * hour, so its owner can add it.
   */
  private async stranger(m: ChannelInbound): Promise<void> {
    const s = this.deps.settings();
    if (s.unknownChatReply !== 'hint') {
      this.deps.logger.debug(`ignored a message from ${this.type}:${m.senderId} in chat ${m.chatId}: not allowed`);
      return this.dismiss(m);
    }
    const now = this.deps.now?.() ?? Date.now();
    const last = this.hinted.get(m.chatId);
    if (last !== undefined && now - last < HINT_EVERY_MS) return this.dismiss(m);
    this.hinted.delete(m.chatId);
    this.hinted.set(m.chatId, now);
    if (this.hinted.size > MAX_HINTED) this.hinted.delete(this.hinted.keys().next().value as string);
    this.deps.logger.info(`a ${this.type} chat that may not use the bot wrote to it: chat id ${m.chatId}, user id ${m.senderId}`);
    const ids = m.senderId === m.chatId ? `chat id ${m.chatId}` : `chat id ${m.chatId}, your user id ${m.senderId}`;
    await this.say(m.replyRef ? { chatId: m.chatId, replyRef: m.replyRef } : { chatId: m.chatId }, { kind: 'text', text: `This bot does not answer this chat yet (${ids}). To use it, ask its owner to allow this id.` });
  }

  private async dismiss(m: ChannelInbound): Promise<void> {
    if (!m.replyRef || !this.deps.adapter.dismiss) return;
    await this.deps.adapter.dismiss(m).catch((err: unknown) => this.deps.logger.debug(`could not withdraw a ${this.type} reply`, { error: describeError(err) }));
  }

  /** Sends an intent to a chat, in order with everything else for that chat. */
  private say(target: DeliveryTarget, intent: RenderIntent, after?: (ref: string | undefined) => void): Promise<void> {
    const prev = this.queues.get(target.chatId) ?? Promise.resolve();
    const next = prev.then(async () => {
      try {
        const ref = await this.deps.adapter.deliver(target, intent);
        after?.(ref);
      } catch (err) {
        this.deps.logger.warn(`could not send to ${this.type} chat ${target.chatId}`, { intent: intent.kind, error: describeError(err) });
      }
    });
    this.queues.set(target.chatId, next);
    void next.then(() => {
      if (this.queues.get(target.chatId) === next) this.queues.delete(target.chatId);
    });
    return next;
  }

  private startTyping(sessionId: string, target: DeliveryTarget): void {
    if (!this.deps.adapter.manifest.typingIndicator) return;
    const existing = this.typing.get(sessionId);
    if (existing) return;
    const send = () => void this.deps.adapter.deliver(target, { kind: 'typing' }).catch(() => undefined);
    send();
    const until = Date.now() + TYPING_MAX_MS;
    const timer = setInterval(() => (Date.now() > until ? this.stopTyping(sessionId) : send()), TYPING_EVERY_MS);
    timer.unref?.();
    this.typing.set(sessionId, { timer, until });
  }

  private stopTyping(sessionId: string): void {
    const t = this.typing.get(sessionId);
    if (t) clearInterval(t.timer);
    this.typing.delete(sessionId);
  }

  private onEvent(e: EngineEvent): void {
    const target = this.targets.get(e.sessionId);
    if (!target) return;
    if (e.type === 'session.closed') return this.untrack(e.sessionId);
    if (endsTurn(e)) this.stopTyping(e.sessionId);
    if (e.type === 'approval.resolved') {
      const shown = this.approvals.get(e.payload.approvalId);
      if (shown) {
        this.approvals.delete(e.payload.approvalId);
        void this.deps.adapter.edit(shown.target, shown.ref, `🔐 ${shown.tool}: ${DECISION_TEXT[e.payload.decision] ?? e.payload.decision}`).catch(() => undefined);
      }
      return;
    }
    const intents = render(e, { showToolCalls: this.deps.settings().showToolCalls, load: (id) => this.deps.media?.bytes(id) ?? Promise.resolve(undefined) });
    for (const intent of intents) {
      if (intent.kind === 'typing') this.startTyping(e.sessionId, target);
      else if (intent.kind === 'approval') void this.say(target, intent, (ref) => ref && this.approvals.set(intent.approvalId, { target, ref, tool: intent.tool }));
      else if (intent.kind === 'file') void this.sendFile(target, intent);
      else void this.say(target, intent);
    }
  }

  /** Only files the agent produced: a tool that reads the user's own upload does not send it back. */
  private async sendFile(target: DeliveryTarget, intent: Extract<RenderIntent, { kind: 'file' }>): Promise<void> {
    const item = await this.deps.media?.get(intent.mediaId);
    if (!item || item.direction !== 'outbound' || !this.deps.adapter.manifest.attachmentsOut.includes(item.kind) || this.sentFiles.has(item.id)) return;
    this.sentFiles.add(item.id);
    if (this.sentFiles.size > 1000) this.sentFiles.delete(this.sentFiles.values().next().value as string);
    await this.say(target, { ...intent, filename: item.filename, mime: item.mime, media: item.kind });
  }
}

function titleOf(text: string): string | undefined {
  const t = text.replace(/\s+/g, ' ').trim();
  if (!t || t.startsWith('/')) return undefined;
  return t.length > 80 ? `${t.slice(0, 79)}…` : t;
}

function mb(bytes: number): string {
  return `${(bytes / 1_048_576).toFixed(bytes < 10_485_760 ? 1 : 0)} MB`;
}
