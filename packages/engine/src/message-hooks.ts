import { z } from 'zod';
import { OutboundAuth, OutboundError, checkedAddress, isHere, parseObject } from '@oneagento/auth';
import type { Outbound } from '@oneagento/auth';
import { meta } from '@oneagento/config';
import type { ConfigIssue, SchemaRegistry } from '@oneagento/config';
import type { Clock, ContentPart, Message, Principal, SessionKind } from '@oneagento/contracts';
import { describeError, registryKind } from '@oneagento/kernel';
import type { Logger } from '@oneagento/kernel';
import type { ConversationStore, EraseReason, Housekeeper, Job, JobQueue } from '@oneagento/store';

export type HookMoment = 'before_store' | 'before_answer' | 'after_store';
export type HookFrom = 'user' | 'assistant' | 'tool';

export interface HookFile {
  name: string;
  type: string;
  size?: number;
}

/** A message as a hook sees it. */
export interface HookedMessage {
  id: string;
  /** Missing for the first message of a conversation: at `before_store` there is no conversation yet. */
  sessionId?: string;
  agent: string;
  surface?: string;
  /** The person the agent works for, and how the agent knows them. */
  user: { id: string; kind: string; role?: string };
  from: HookFrom;
  text: string;
  files?: HookFile[];
  /** after_store: grows with every message of the conversation, for the right order. Numbers may be left out. */
  number?: number;
  /** after_store: when it was stored (epoch milliseconds). */
  at?: number;
  /** after_store: the answer was stopped here. */
  stopped?: boolean;
  /** after_store, `from: tool`: what the tools gave back. */
  tools?: { name: string; status: string; text: string }[];
  /** after_store, `from: tool`: this message was sent before, while the call it names still waited; here is its result. */
  resolved?: string;
}

export type HookVerdict = { action: 'allow' } | { action: 'replace'; text: string } | { action: 'refuse'; reason?: string };

export type HookErased = { sessionId: string; userId: string; reason: EraseReason } | { userId: string; reason: EraseReason };

/**
 * Sees messages on their way: people's before anything of them is kept, answers before a person sees
 * them, and copies of what was stored. Register one with `ctx.register(MESSAGE_HOOKS, 'name', hook)`.
 */
export interface MessageHook {
  /** False: not for this agent, or not now. Default: everything it has a method for. */
  wants?(moment: HookMoment, agent: string): boolean;
  /** Nothing returned means allow. */
  beforeStore?(message: HookedMessage): Promise<HookVerdict | undefined>;
  beforeAnswer?(message: HookedMessage): Promise<HookVerdict | undefined>;
  /** Tried again for a day while it throws, so the same message can come twice: `id` tells. */
  afterStore?(message: HookedMessage): Promise<void>;
  /** A conversation, or everything of a user, was erased here. */
  erased?(what: HookErased, id: string): Promise<void>;
  /** Which messages `afterStore` gets. Default: user and assistant. */
  messages?: readonly HookFrom[];
  /** When a check fails or takes too long. Default: refuse. */
  onError?: 'refuse' | 'allow';
  /** Default 30 s. */
  timeoutMs?: number;
  /** What the person sees instead of an answer that was refused. */
  refusedText?: string;
}
export type NamedMessageHook = MessageHook & { name: string };
/** A function gives hooks that can change while the agent runs, such as those of the settings. */
export const MESSAGE_HOOKS = registryKind<MessageHook | (() => readonly NamedMessageHook[])>('message-hook');

// ── the settings ────────────────────────────────────────────────────────────

const MOMENTS = ['before_store', 'before_answer', 'after_store'] as const;
const DEFAULT_REFUSED = 'I cannot give this answer.';

const HookConfig = z
  .strictObject({
    name: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/, 'lowercase letters, digits, _ and -').meta(meta({ description: 'Your name for it.' })),
    when: z.enum(MOMENTS).meta(meta({ description: '`before_store`: a message of a person, before anything of it is kept; the address allows, replaces or refuses it. `before_answer`: the agent\'s answer, before the person sees it; it then appears at once, not word by word. `after_store`: a copy of each message, as stored; nothing waits for it.' })),
    url: z.string().min(1).meta(meta({ description: 'Where the messages go: https, or an address on this computer.' })),
    auth: OutboundAuth.meta(meta({ description: 'How this agent proves who it is there.' })),
    on_error: z.enum(['refuse', 'allow']).optional().meta(meta({ description: 'before_store, before_answer, needed there: what happens while the address does not answer. `refuse`: nobody can chat. `allow`: messages pass unchecked.' })),
    timeout_seconds: z.number().positive().max(30).optional().meta(meta({ description: 'How long to wait for an answer. Default: 2 for a check, 10 for a copy.' })),
    agents: z.array(z.string().min(1)).min(1).optional().meta(meta({ description: 'Only for these agents. Default: all.' })),
    messages: z.array(z.enum(['user', 'assistant', 'tool'])).min(1).optional().meta(meta({ description: 'after_store: which messages. Default: [user, assistant]. `tool` adds what tools gave back, which can hold data of other systems.' })),
    refused_text: z.string().min(1).max(2000).optional().meta(meta({ description: `before_answer: what the person sees instead of a refused answer. Default: "${DEFAULT_REFUSED}"` })),
  })
  .superRefine((h, ctx) => {
    const problem = (path: string, message: string) => ctx.addIssue({ code: 'custom', path: [path], message });
    if (h.when === 'after_store') {
      if (h.on_error) problem('on_error', 'nothing waits for a copy, so on_error has no meaning with after_store; a copy is tried again for a day');
    } else if (!h.on_error) problem('on_error', 'choose what happens while the address does not answer: `refuse` (nobody can chat meanwhile) or `allow` (messages pass unchecked). There is no right default');
    if (h.messages && h.when !== 'after_store') problem('messages', 'messages is for after_store');
    if (h.refused_text && h.when !== 'before_answer') problem('refused_text', 'refused_text is for before_answer');
    if (h.url.includes('${')) return;
    try {
      const url = checkedAddress(h.url);
      if (h.auth.mode === 'none' && !isHere(url)) problem('auth', `mode 'none' is only for this computer: '${url.host}' could not tell who is calling`);
    } catch (err) {
      problem('url', describeError(err));
    }
  })
  .meta(meta({ atomic: true }));
type HookConfig = z.infer<typeof HookConfig>;

const SECTION = 'message_hooks';

export function registerMessageHooksSchema(registry: SchemaRegistry): void {
  registry.section(
    SECTION,
    z
      .array(HookConfig)
      .superRefine((all, ctx) => {
        const seen = new Set<string>();
        all.forEach((h, i) => {
          if (seen.has(h.name)) ctx.addIssue({ code: 'custom', path: [i, 'name'], message: `message hook '${h.name}' is defined twice` });
          seen.add(h.name);
        });
      })
      .default([])
      .meta(meta({ impact: 'live', mutableBy: 'operator', security: true, description: 'Your own system sees messages: it can check them before they are stored or answered, or get a copy. While an entry has a mistake, messages are refused, so that none passes unchecked.' })),
  );
  registry.crossRef('message-hook-agents', (config) => {
    const known = new Set(['assistant', ...((config.agents as { catalog?: { id: string }[] } | undefined)?.catalog ?? []).map((a) => a.id)]);
    return ((config[SECTION] as HookConfig[] | undefined) ?? []).flatMap((h) =>
      (h.agents ?? []).filter((a) => !known.has(a)).map((a) => ({ severity: 'error' as const, path: `${SECTION}[${h.name}].agents`, message: `there is no agent '${a}', so its messages would pass unchecked` })));
  });
}

/** A mistake in the settings of hooks, or undefined. An entry with one is left out of them, so somebody has to say so. */
export const hookMistake = (issues: readonly ConfigIssue[]): string | undefined =>
  issues.find((i) => i.severity === 'error' && (i.path === SECTION || i.path?.startsWith(`${SECTION}[`) || i.path?.startsWith(`${SECTION}.`)))?.message;

const Verdict = z.discriminatedUnion('action', [
  z.object({ action: z.literal('allow') }),
  z.object({ action: z.literal('replace'), text: z.string().refine((t) => t.trim() !== '', 'empty') }),
  z.object({ action: z.literal('refuse'), reason: z.string().optional() }),
]);

/** The hooks of the settings: each asks an address. */
export function settingsHooks(entries: readonly HookConfig[], outbound: () => Pick<Outbound, 'post'>): NamedMessageHook[] {
  return entries.map((h) => {
    const timeoutMs = (h.timeout_seconds ?? (h.when === 'after_store' ? 10 : 2)) * 1000;
    const post = async (id: string, body: unknown) => {
      const answer = await outbound().post({ url: h.url, auth: h.auth, id, body: JSON.stringify(body), timeoutMs });
      if (!answer.ok) throw new Error(`the address answered with HTTP ${answer.status}`);
      return answer.text;
    };
    // The moment is part of the id: one address may take several, and drops ids it has seen.
    const send = (m: HookedMessage) => post(`${m.id}-${h.when}${m.resolved ? `-${m.resolved}` : ''}`, {
      type: `message.${h.when}`, id: m.id, ...(m.sessionId ? { session_id: m.sessionId } : {}), agent: m.agent, ...(m.surface ? { surface: m.surface } : {}), user: m.user,
      ...(m.number === undefined ? {} : { number: m.number }), ...(m.at === undefined ? {} : { at: new Date(m.at).toISOString() }),
      message: { from: m.from, text: m.text, ...(m.files?.length ? { files: m.files } : {}), ...(m.stopped ? { stopped: true } : {}), ...(m.tools ? { tools: m.tools } : {}), ...(m.resolved ? { resolved: m.resolved } : {}) },
    });
    const ask = async (m: HookedMessage): Promise<HookVerdict> => {
      const verdict = Verdict.safeParse(parseObject(await send(m)));
      if (!verdict.success) throw new Error('the address did not answer with {"action": "allow"}, {"action": "replace", "text": "…"} or {"action": "refuse"}');
      return verdict.data;
    };
    return {
      name: h.name, wants: (moment, agent) => moment === h.when && (!h.agents || h.agents.includes(agent)), timeoutMs,
      ...(h.on_error ? { onError: h.on_error } : {}), ...(h.messages ? { messages: h.messages } : {}), ...(h.refused_text ? { refusedText: h.refused_text } : {}),
      ...(h.when === 'before_store' ? { beforeStore: ask } : {}),
      ...(h.when === 'before_answer' ? { beforeAnswer: ask } : {}),
      ...(h.when === 'after_store'
        ? {
            afterStore: async (m: HookedMessage) => void (await send(m)),
            erased: async (e: HookErased, id: string) =>
              void (await post(id, 'sessionId' in e
                ? { type: 'conversation.erased', id, session_id: e.sessionId, user: { id: e.userId }, reason: e.reason }
                : { type: 'user.erased', id, user: { id: e.userId }, reason: e.reason })),
          }
        : {}),
    };
  });
}

// ── what the engine asks ────────────────────────────────────────────────────

/** Conversations between agents, and check-ins nobody reads, are not messages of people. */
const NOT_FOR_HOOKS = new Set<SessionKind>(['subagent', 'heartbeat']);
/** `asked`: a person wrote into it all the same. */
export const forHooks = (kind: SessionKind, asked = false): boolean => asked || !NOT_FOR_HOOKS.has(kind);

export const hookUser = (p: Principal): HookedMessage['user'] => ({ id: p.userId, kind: p.kind, ...(p.role ? { role: p.role } : {}) });

/** Everything readable a person sent, so that nothing goes past a check. */
export const hookText = (parts: readonly { type: string; text?: string; json?: unknown }[]): string =>
  parts.flatMap((p) => (p.type === 'text' ? [p.text ?? ''] : p.type === 'data' ? [p.text ?? JSON.stringify(p.json ?? null)] : [])).join('\n');

export const hookFiles = (parts: readonly { type: string }[]): HookFile[] =>
  (parts as readonly ContentPart[]).flatMap((p) => (p.type === 'media' ? [{ name: p.filename ?? p.mediaId, type: p.mime, ...(p.size === undefined ? {} : { size: p.size }) }] : []));

/** The text of a message replaced by another; files stay. */
export const withText = (parts: readonly ContentPart[], text: string): ContentPart[] => [{ type: 'text', text }, ...parts.filter((p) => p.type === 'media')];

export type Checked =
  | { status: 'ok'; text: string; replaced: boolean }
  | { status: 'refused'; reason?: string; instead: string }
  /** The check could not be made, and its hook says that nothing passes then. */
  | { status: 'unavailable'; instead: string };

/** Who and what a stored message belongs to, for its copies. */
export interface CopyOf {
  agent: string;
  surface?: string;
  user: HookedMessage['user'];
  /** The call whose result came in after the message was stored. */
  resolved?: string;
}

type CopyJob = ({ copy: string } & CopyOf) | { erased: HookErased };

const COPY_JOB = 'message_hook:';
const LEASE_MS = 60_000;
const BATCH = 10;
const TICK_MS = 5_000;
const MINUTE = 60_000;
/** About a day in all. */
const PAUSES_MS = [5_000, 30_000, 2 * MINUTE, 10 * MINUTE, 30 * MINUTE, 60 * MINUTE, 2 * 60 * MINUTE, 4 * 60 * MINUTE, 8 * 60 * MINUTE, 8 * 60 * MINUTE];
const DAY = 24 * 60 * MINUTE;

export interface MessageHooksDeps {
  entries(): readonly { name: string; value: MessageHook | (() => readonly NamedMessageHook[]) }[];
  /** What is wrong with the settings of hooks, if anything. */
  mistake(): string | undefined;
  /** Undefined without a database: then there are no copies. */
  jobs(): JobQueue | undefined;
  store(): ConversationStore;
  clock: Clock;
  logger: Logger;
  /** Tells the operator that a hook does not work, or works again. */
  report(name: string, problem: string | undefined): void;
  /** Records that something was refused. Never what. */
  refused(name: string, moment: HookMoment, m: Omit<HookedMessage, 'text' | 'files'>): void;
}

/** What a hook may say to a person: one short text. */
const shortReason = (text: string | undefined): string | undefined => {
  // eslint-disable-next-line no-control-regex
  const t = text?.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  return t ? (t.length > 500 ? `${t.slice(0, 499)}…` : t) : undefined;
};

export class MessageHooks {
  private readonly deps: MessageHooksDeps;
  private readonly failing = new Set<string>();
  private readonly draining = new Map<string, Promise<void>>();
  private readonly again = new Set<string>();
  private timer?: NodeJS.Timeout;
  private stopped = false;

  constructor(deps: MessageHooksDeps) {
    this.deps = deps;
  }

  private all(): NamedMessageHook[] {
    return this.deps.entries().flatMap(({ name, value }) => {
      if (typeof value === 'function') return [...value()];
      // The methods of a class stay on its object.
      return [Object.create(value, { name: { value: name } }) as NamedMessageHook];
    });
  }

  private wanting(moment: HookMoment, agent?: string): NamedMessageHook[] {
    const method = ({ before_store: 'beforeStore', before_answer: 'beforeAnswer', after_store: 'afterStore' } as const)[moment];
    return this.all().filter((h) => h[method] && (agent === undefined || (h.wants?.(moment, agent) ?? true)));
  }

  /** Whether a check stands between a message and its place. Without `agent`: for any of them. */
  checks(moment: 'before_store' | 'before_answer', agent?: string): boolean {
    return this.deps.mistake() !== undefined || this.wanting(moment, agent).length > 0;
  }

  private working(name: string, problem?: string): void {
    if (problem === undefined && !this.failing.delete(name)) return;
    if (problem !== undefined) this.failing.add(name);
    this.deps.report(name, problem);
  }

  /** Asks the hooks one after another, each with the text the one before left. `signal`: stop waiting; then it throws. */
  async check(moment: 'before_store' | 'before_answer', message: HookedMessage, signal?: AbortSignal): Promise<Checked> {
    const mistake = this.deps.mistake();
    if (mistake !== undefined) return { status: 'unavailable', instead: DEFAULT_REFUSED };
    let { text } = message;
    for (const hook of this.wanting(moment, message.agent)) {
      const asked = { ...message, text };
      const instead = hook.refusedText ?? DEFAULT_REFUSED;
      let verdict: HookVerdict | undefined;
      const late = new AbortController();
      let stop: (() => void) | undefined;
      const timeoutMs = hook.timeoutMs ?? 30_000;
      try {
        verdict = await Promise.race([
          moment === 'before_store' ? hook.beforeStore?.(asked) : hook.beforeAnswer?.(asked),
          // The whole of it: a token from a login server, a second try and the answer. A little later than the request itself, whose reason says more.
          this.deps.clock.sleep(timeoutMs + 250, late.signal).then(() => { throw new OutboundError('timeout', `no answer within ${timeoutMs / 1000} s`); }),
          ...(signal ? [new Promise<never>((_, reject) => {
            stop = () => reject(new Error('stopped'));
            if (signal.aborted) stop();
            else signal.addEventListener('abort', stop, { once: true });
          })] : []),
        ]);
        this.working(hook.name);
      } catch (err) {
        if (signal?.aborted) throw err;
        const passes = hook.onError === 'allow';
        this.working(hook.name, `${describeError(err)}; ${passes ? 'messages pass unchecked' : moment === 'before_store' ? 'messages are refused' : 'answers are held back'} meanwhile`);
        this.deps.logger.warn('a message could not be checked', { hook: hook.name, when: moment, passes, error: describeError(err) });
        if (passes) continue;
        return { status: 'unavailable', instead };
      } finally {
        late.abort();
        if (stop) signal?.removeEventListener('abort', stop);
      }
      if (verdict?.action === 'replace') text = verdict.text;
      if (verdict?.action === 'refuse') {
        const { text: _text, files: _files, ...what } = message;
        this.deps.refused(hook.name, moment, what);
        const reason = shortReason(verdict.reason);
        return { status: 'refused', instead, ...(reason ? { reason } : {}) };
      }
    }
    return { status: 'ok', text, replaced: text !== message.text };
  }

  // ── copies ──

  /** Queues the copies of a message in the transaction that stores it, so that none gets lost. Only its id is queued, not its text. */
  async queue(tx: ConversationStore, message: Message, of: CopyOf): Promise<void> {
    if (message.role !== 'user' && message.role !== 'assistant' && message.role !== 'tool') return;
    if (message.role === 'assistant' && !hookText(message.parts)) return;
    for (const hook of this.wanting('after_store', of.agent)) {
      if (!(hook.messages ?? ['user', 'assistant']).includes(message.role)) continue;
      await this.enqueue(tx.jobs(), hook.name, `${message.sessionId}:${message.id}${of.resolved ? `:${of.resolved}` : ''}`, { copy: message.id, ...of });
    }
  }

  private enqueue(jobs: JobQueue, hook: string, key: string, payload: CopyJob, delayMs = 0): Promise<string> {
    return jobs.enqueue<CopyJob>({ kind: COPY_JOB + hook, key: `${COPY_JOB}${key}:${hook}`, payload, maxAttempts: PAUSES_MS.length + 1, runAt: this.deps.clock.now() + delayMs });
  }

  /** Something was queued: send it now instead of at the next look. */
  kick(): void {
    if (this.timer) this.sendDue();
  }

  private sendDue(): void {
    for (const hook of this.wanting('after_store')) this.drain(hook.name);
  }

  /** One line per hook, so that an address that hangs holds up nobody else. */
  private drain(name: string): void {
    this.again.add(name);
    if (this.draining.has(name)) return;
    const work = (async () => {
      while (this.again.delete(name) && !this.stopped) await this.sendBatches(name);
    })()
      .catch((err: unknown) => this.deps.logger.warn('copies of messages wait: the queue could not be read', { hook: name, error: describeError(err) }))
      .finally(() => this.draining.delete(name));
    this.draining.set(name, work);
  }

  private async sendBatches(name: string): Promise<void> {
    const jobs = this.deps.jobs();
    while (jobs && !this.stopped) {
      const hook = this.wanting('after_store').find((h) => h.name === name);
      if (!hook) return;
      const batch = await jobs.lease<CopyJob>([COPY_JOB + name], LEASE_MS, BATCH);
      if (!batch.length) return;
      const sent = await Promise.all(batch.map((job) => this.deliver(jobs, hook, job)));
      // Nobody is there: what else waits need not find that out one by one.
      if (!sent.some(Boolean)) return;
    }
  }

  private async deliver(jobs: JobQueue, hook: NamedMessageHook, job: Job<CopyJob>): Promise<boolean> {
    try {
      if ('erased' in job.payload) await hook.erased?.(job.payload.erased, job.id);
      else {
        const message = await this.deps.store().getMessage(job.payload.copy);
        // Erased in the meantime: then there is nothing to copy any more.
        if (message) await hook.afterStore?.(copyOf(message, job.payload));
      }
      await jobs.complete(job.id);
      this.working(hook.name);
      return true;
    } catch (err) {
      const status = await jobs.fail(job.id, describeError(err), PAUSES_MS[Math.min(job.attempts, PAUSES_MS.length) - 1] as number);
      this.working(hook.name, `${describeError(err)}; ${status === 'dead' ? 'a copy was given up after a day' : 'copies wait and are tried again for a day'}`);
      this.deps.logger.warn(status === 'dead' ? 'a copy of a message was given up' : 'a copy of a message could not be delivered', { hook: hook.name, attempt: job.attempts, error: describeError(err) });
      return false;
    }
  }

  start(): void {
    this.timer = setInterval(() => this.sendDue(), TICK_MS);
    this.timer.unref();
    this.sendDue();
  }

  /** What is being sent may finish for a moment; the rest waits in the database. */
  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    await Promise.race([Promise.all(this.draining.values()), new Promise((r) => setTimeout(r, 2_000).unref())]);
  }

  /** Erasing here is told to those who got copies. */
  readonly housekeeper: Housekeeper = {
    eraseSession: async (sessionId, reason) => {
      const jobs = this.deps.jobs();
      if (!jobs) return 0;
      await jobs.removeKeys(`${COPY_JOB}${sessionId}:`);
      const session = await this.deps.store().getSession(sessionId);
      if (!session || !forHooks(session.kind) || !(await this.deps.store().recentMessages(sessionId, 1)).length) return 0;
      // All of them: the conversation may have had another agent before.
      for (const h of this.wanting('after_store')) if (h.erased) await this.enqueue(jobs, h.name, `erased:${sessionId}`, { erased: { sessionId, userId: session.ownerUserId, reason } });
      this.kick();
      return 0;
    },
    eraseUser: async (userId) => {
      const jobs = this.deps.jobs();
      // Asked at the beginning and at the end of erasing: told once, after the conversations.
      if (jobs) for (const h of this.wanting('after_store')) if (h.erased) await this.enqueue(jobs, h.name, `erased-user:${userId}`, { erased: { userId, reason: 'request' } }, TICK_MS);
      return 0;
    },
    // Copies for a hook that is gone would wait for ever.
    sweep: async (now) => (await this.deps.jobs()?.dropKinds(COPY_JOB, this.wanting('after_store').map((h) => COPY_JOB + h.name), now - DAY)) ?? 0,
  };
}

function copyOf(m: Message, { agent, surface, user, resolved }: CopyOf): HookedMessage {
  const tools = m.parts.flatMap((p) => (p.type === 'tool_result' ? [{ name: p.name, status: p.status, text: hookText(p.content) }] : []));
  const files = hookFiles(m.parts.flatMap((p) => (p.type === 'tool_result' ? p.content : [p])));
  return {
    id: m.id, sessionId: m.sessionId, agent, ...(surface ? { surface } : {}), user, from: m.role as HookFrom, text: hookText(m.parts), ...(files.length ? { files } : {}),
    number: m.seq, at: m.createdAt, ...(m.meta.stopped ? { stopped: true } : {}), ...(m.role === 'tool' ? { tools } : {}), ...(resolved ? { resolved } : {}),
  };
}
