import { InboundEnvelope, hasScope, newId } from '@oneagento/contracts';
import type { Clock, Principal, Session } from '@oneagento/contracts';
import type { ConversationStore } from '@oneagento/store';
import type { AgentCatalog } from './agents.ts';
import type { SessionHub } from './hub.ts';
import type { PageSecrets } from './page-secrets.ts';
import { maskKeysInParts } from './pasted-keys.ts';

export class IngressError extends Error {
  readonly code: 'forbidden' | 'not_found' | 'closed' | 'invalid' | 'rate_limited' | 'budget_exceeded' | 'busy';
  /** For refusals that pass: seconds until a retry can succeed (`Retry-After`). */
  readonly retryAfter?: number;
  constructor(code: IngressError['code'], message: string, retryAfter?: number) {
    super(message);
    this.name = 'IngressError';
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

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

  /**
   * `allow` counts one message against the caller's limit and returns false when it is over.
   * `mediaOwner` says who uploaded a file, so a message can only attach the caller's own files.
   * `maskKeys`: remove pasted keys and tokens from messages (default yes).
   */
  constructor(deps: { hub: SessionHub; store: ConversationStore; agents: AgentCatalog; clock: Clock; allow?: (principal: Principal) => Promise<boolean> | boolean; mediaOwner?: (mediaId: string) => Promise<string | undefined>; refused?: (code: IngressError['code']) => void; maskKeys?: () => boolean; pageSecrets?: PageSecrets }) {
    this.hub = deps.hub;
    this.store = deps.store;
    this.agents = deps.agents;
    this.clock = deps.clock;
    this.allow = deps.allow;
    this.mediaOwner = deps.mediaOwner;
    this.refused = deps.refused;
    this.maskKeys = deps.maskKeys ?? (() => true);
    this.pageSecrets = deps.pageSecrets;
  }

  /** `secrets`: tokens the page sent along (`PageSecrets.pick`). They go past the envelope, because that is stored. */
  async receive(raw: unknown, secrets?: Record<string, string>): Promise<Receipt> {
    try {
      return await this.accept(raw, secrets);
    } catch (err) {
      if (err instanceof IngressError) this.refused?.(err.code);
      throw err;
    }
  }

  private async accept(raw: unknown, secrets?: Record<string, string>): Promise<Receipt> {
    const parsed = InboundEnvelope.safeParse(raw);
    if (!parsed.success) throw new IngressError('invalid', parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
    // Before anything is stored: the title, the inbox, the logs and the model all get the masked text.
    const envelope = this.maskKeys() ? { ...parsed.data, content: maskKeysInParts(parsed.data.content) } : parsed.data;
    const { principal, target } = envelope;
    if (!hasScope(principal, 'chat:send')) throw new IngressError('forbidden', 'this caller may not send messages');
    for (const part of envelope.content) {
      if (part.type !== 'media') continue;
      const owner = this.mediaOwner ? await this.mediaOwner(part.mediaId) : undefined;
      // Someone else's file looks the same as one that does not exist.
      if (owner === undefined || (owner !== principal.userId && !hasScope(principal, 'sessions:all'))) throw new IngressError('not_found', `no file '${part.mediaId}'`);
    }

    let session: Session | undefined;
    let created = false;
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
    } else {
      // A new conversation is titled with the start of its first message until someone renames it.
      const first = envelope.content.find((p) => p.type === 'text')?.text.trim().replace(/\s+/g, ' ');
      session = await this.store.createSession({ ownerUserId: principal.userId, tenantId: principal.tenantId, agent: this.agentFor(envelope), surface: envelope.surface, ...(first ? { title: first.length > 80 ? `${first.slice(0, 79)}…` : first } : {}) });
      created = true;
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
