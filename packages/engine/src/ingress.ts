import { InboundEnvelope, hasScope, newId } from '@oneagento/contracts';
import type { Clock, Principal, Session } from '@oneagento/contracts';
import type { ConversationStore } from '@oneagento/store';
import type { AgentCatalog } from './agents.ts';
import type { SessionHub } from './hub.ts';
import { hookFiles, hookText, hookUser, withText } from './message-hooks.ts';
import type { MessageHooks } from './message-hooks.ts';
import type { PageSecrets } from './page-secrets.ts';
import { maskKeysInParts } from './pasted-keys.ts';

export class IngressError extends Error {
  readonly code: 'forbidden' | 'not_found' | 'closed' | 'invalid' | 'rate_limited' | 'budget_exceeded' | 'busy' | 'refused' | 'unavailable';
  /** For refusals that pass: seconds until a retry can succeed (`Retry-After`). */
  readonly retryAfter?: number;
  constructor(code: IngressError['code'], message: string, retryAfter?: number) {
    super(message);
    this.name = 'IngressError';
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

export interface SendOptions {
  /** Tokens the page sent along (`PageSecrets.pick`). They go past the envelope, because that is stored. */
  secrets?: Record<string, string>;
  /** For a message that begins a conversation: the id it gets, and what to do before its first turn starts. */
  start?: { id?: string; created?: (session: Session) => Promise<void> | void };
  /** Gives a conversation without a title one from this message. */
  title?: boolean;
}

const titleFrom = (content: InboundEnvelope['content']): string | undefined => {
  const first = content.find((p) => p.type === 'text')?.text.trim().replace(/\s+/g, ' ');
  return first ? (first.length > 80 ? `${first.slice(0, 79)}…` : first) : undefined;
};

export interface Receipt {
  sessionId: string;
  messageId: string;
  /** True when this delivery repeated an earlier one and was ignored. */
  duplicate: boolean;
  created: boolean;
}

/**
 * The single entry for every surface (web, bots, MCP, agents, CLI). It checks who is
 * calling, finds or creates the session, and stores the message before anything runs.
 */
export class Ingress {
  private readonly hub: SessionHub;
  private readonly store: ConversationStore;
  private readonly agents: AgentCatalog;
  private readonly clock: Clock;
  private readonly allow?: (principal: Principal) => Promise<boolean> | boolean;
  private readonly mediaOwner?: (mediaId: string) => Promise<string | undefined>;
  private readonly refused?: (code: IngressError['code']) => void;
  private readonly maskKeys: () => boolean;
  private readonly pageSecrets?: PageSecrets;
  private readonly hooks?: MessageHooks;
  private readonly dropFile?: (mediaId: string, ownerUserId: string) => Promise<void>;
  /** Messages of one conversation keep their order while each is being checked. */
  private readonly lines = new Map<string, Promise<void>>();

  /**
   * `allow` counts one message against the caller's limit and returns false when it is over.
   * `mediaOwner` says who uploaded a file, so a message can only attach the caller's own files.
   * `maskKeys`: remove pasted keys and tokens from messages (default yes).
   * `hooks` check messages before anything of them is kept; `dropFile` deletes a file of a refused one.
   */
  constructor(deps: { hub: SessionHub; store: ConversationStore; agents: AgentCatalog; clock: Clock; allow?: (principal: Principal) => Promise<boolean> | boolean; mediaOwner?: (mediaId: string) => Promise<string | undefined>; refused?: (code: IngressError['code']) => void; maskKeys?: () => boolean; pageSecrets?: PageSecrets; hooks?: MessageHooks; dropFile?: (mediaId: string, ownerUserId: string) => Promise<void> }) {
    this.hub = deps.hub;
    this.store = deps.store;
    this.agents = deps.agents;
    this.clock = deps.clock;
    this.allow = deps.allow;
    this.mediaOwner = deps.mediaOwner;
    this.refused = deps.refused;
    this.maskKeys = deps.maskKeys ?? (() => true);
    this.pageSecrets = deps.pageSecrets;
    this.hooks = deps.hooks;
    this.dropFile = deps.dropFile;
  }

  async receive(raw: unknown, opts: SendOptions = {}): Promise<Receipt> {
    try {
      return await this.accept(raw, opts);
    } catch (err) {
      if (err instanceof IngressError) this.refused?.(err.code);
      throw err;
    }
  }

  private async accept(raw: unknown, { secrets, start, title }: SendOptions): Promise<Receipt> {
    const parsed = InboundEnvelope.safeParse(raw);
    if (!parsed.success) throw new IngressError('invalid', parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
    // Before anything is stored: the title, the inbox, the logs and the model all get the masked text.
    let envelope: InboundEnvelope = this.maskKeys() ? { ...parsed.data, content: maskKeysInParts(parsed.data.content) } : parsed.data;
    const { principal, target } = envelope;
    if (!hasScope(principal, 'chat:send')) throw new IngressError('forbidden', 'this caller may not send messages');
    for (const part of envelope.content) {
      if (part.type !== 'media') continue;
      const owner = this.mediaOwner ? await this.mediaOwner(part.mediaId) : undefined;
      // Someone else's file looks the same as one that does not exist.
      if (owner === undefined || (owner !== principal.userId && !hasScope(principal, 'sessions:all'))) throw new IngressError('not_found', `no file '${part.mediaId}'`);
    }

    let session: Session | undefined;
    // Refused before it is counted, checked or kept.
    const agent = target.sessionId ? undefined : this.agentFor(envelope);
    if (target.sessionId) {
      session = hasScope(principal, 'sessions:all') ? await this.store.getSession(target.sessionId) : await this.store.getOwnedSession(target.sessionId, principal.userId);
      // A session owned by someone else looks the same as one that does not exist.
      if (!session) throw new IngressError('not_found', 'no such session');
      if (session.state === 'closed') throw new IngressError('closed', 'this session is closed');
      // The pin applies here too (the actor switches the agent at turn start); a pin to an agent that is not defined refuses, as for a new conversation.
      if (principal.agentPin && !this.agents.has(principal.agentPin)) throw new IngressError('forbidden', `the agent this caller is limited to ('${principal.agentPin}') is not defined`);
      // Bounded inbox: refused before it counts against the caller's rate limit.
      const waiting = await this.hub.queueFull(session.id);
      if (waiting !== undefined) throw new IngressError('busy', `this conversation is busy: ${waiting} messages are already waiting; send this again once it has caught up`);
    }

    if (this.allow && !(await this.allow(principal))) throw new IngressError('rate_limited', 'too many messages — slow down', 60);
    const budget = principal.limits.tokensPerDay;
    if (budget) {
      const now = this.clock.now();
      const midnight = now - (now % 86_400_000);
      if ((await this.store.tokensUsedSince(principal.userId, midnight)) >= budget) {
        throw new IngressError('budget_exceeded', `today's allowance of ${budget} tokens is used up; it renews at 00:00 UTC`, (midnight + 86_400_000 - now) / 1000);
      }
    }

    const trust = envelope.trust === 'untrusted' || principal.trust === 'untrusted' ? 'untrusted' : 'trusted';
    const messageId = newId('msg', this.clock.now());
    const answering = agent ?? principal.agentPin ?? (session as Session).agent;
    const leave = session && this.hooks?.checks('before_store') ? this.queueUp(session.id) : undefined;
    try {
      if (this.hooks?.checks('before_store', answering)) {
        envelope = { ...envelope, content: await this.check(this.hooks, messageId, envelope, answering, session) };
        if (session) {
          await leave?.turn;
          // It may have been closed or erased while the check ran.
          const now = await this.store.getSession(session.id);
          if (!now) throw new IngressError('not_found', 'no such session');
          if (now.state === 'closed') throw new IngressError('closed', 'this session is closed');
        }
      } else await leave?.turn;

      const created = !session;
      // Titled with the start of its first message until someone renames it: the message as checked.
      const named = titleFrom(envelope.content);
      if (!session) {
        session = await this.store.createSession({ ...(start?.id ? { id: start.id } : {}), ownerUserId: principal.userId, tenantId: principal.tenantId, agent: answering, surface: envelope.surface, ...(named ? { title: named } : {}) });
        await start?.created?.(session);
      } else if (title && named && !session.title) await this.store.updateSession(session.id, { title: named });

      if (secrets) this.pageSecrets?.keep(messageId, principal.userId, secrets);
      let result;
      try {
        result = await this.hub.submit(session.id, { t: 'user_message', messageId, envelope: { ...envelope, trust } }, envelope.idempotencyKey);
      } catch (err) {
        this.pageSecrets?.forget(messageId);
        throw err;
      }
      if (result.duplicate) this.pageSecrets?.forget(messageId);
      return { sessionId: session.id, messageId, duplicate: result.duplicate, created };
    } finally {
      leave?.done();
    }
  }

  /** A place in the line of a conversation: `turn` resolves once everything before it is through. */
  private queueUp(sessionId: string): { turn: Promise<void>; done: () => void } {
    const turn = this.lines.get(sessionId) ?? Promise.resolve();
    let done!: () => void;
    const through = new Promise<void>((r) => { done = r; });
    const mine = turn.then(() => through);
    this.lines.set(sessionId, mine);
    void mine.then(() => { if (this.lines.get(sessionId) === mine) this.lines.delete(sessionId); });
    return { turn, done };
  }

  /** What is left of a message after the hooks saw it. Refused: nothing of it stays, not even its files. */
  private async check(hooks: MessageHooks, id: string, envelope: InboundEnvelope, agent: string, session?: Session): Promise<InboundEnvelope['content']> {
    const { principal, content } = envelope;
    const text = hookText(content);
    const files = hookFiles(content);
    const checked = await hooks.check('before_store', { id, ...(session ? { sessionId: session.id } : {}), agent, surface: envelope.surface, user: hookUser(principal), from: 'user', text, ...(files.length ? { files } : {}) });
    if (checked.status === 'ok') return checked.replaced ? withText(content, checked.text) : content;
    // A message that could not be checked can be sent again, with its files.
    if (checked.status === 'unavailable') throw new IngressError('unavailable', 'messages cannot be checked at the moment, so this one was not taken; try again later', 30);
    for (const part of content) if (part.type === 'media') await this.dropFile?.(part.mediaId, principal.userId);
    throw new IngressError('refused', checked.reason ?? 'this message was not accepted');
  }

  /** Creates an empty conversation for this caller, with the same agent rules as a first message. */
  async open(principal: Principal, opts: { agent?: string; title?: string; id?: string; surface?: string } = {}): Promise<Session> {
    if (!hasScope(principal, 'chat:send')) throw new IngressError('forbidden', 'this caller may not start conversations');
    const surface = opts.surface ?? 'api';
    const agent = this.agentFor({ surface, principal, target: opts.agent ? { agent: opts.agent } : {}, content: [{ type: 'text', text: '-' }] });
    return this.store.createSession({ ownerUserId: principal.userId, tenantId: principal.tenantId, agent, surface, ...(opts.title ? { title: opts.title } : {}), ...(opts.id ? { id: opts.id } : {}) });
  }

  /** A role's pinned agent is a ceiling nothing overrides; a caller may choose only with the scope to do so. */
  private agentFor(envelope: InboundEnvelope): string {
    const { principal, target } = envelope;
    if (principal.agentPin) {
      // Falling back to another agent could hand a restricted caller a more capable one.
      if (!this.agents.has(principal.agentPin)) throw new IngressError('forbidden', `the agent this caller is limited to ('${principal.agentPin}') is not defined`);
      return principal.agentPin;
    }
    if (target.agent) {
      if (!hasScope(principal, 'agents:choose')) throw new IngressError('forbidden', 'this caller may not choose an agent');
      if (!this.agents.has(target.agent)) throw new IngressError('not_found', `no agent named '${target.agent}'`);
      return target.agent;
    }
    return this.agents.defaultId;
  }
}
