import { createHmac } from 'node:crypto';
import { OutboundAuth } from '@oneagento/auth';
import type { Outbound } from '@oneagento/auth';
import { z } from 'zod';
import { defineTool, failure } from '@oneagento/engine';
import type { ToolDefinition } from '@oneagento/engine';
import { hasScope } from '@oneagento/contracts';
import type { Clock, Principal, SessionCommand } from '@oneagento/contracts';
import { describeError, registryKind } from '@oneagento/kernel';
import type { Logger } from '@oneagento/kernel';
import type { AlertLevel, ConversationStore, JobQueue, Notification, NotificationsRepo } from '@oneagento/store';
import { isoSeconds } from './rules.ts';

export const DELIVER_JOB = 'notify.deliver';
export const ALERT_LEVELS = ['info', 'warning', 'critical'] as const;

export interface SinkResult {
  ok: boolean;
  error?: string;
  /** Trying again cannot help (nothing there to show it on): no retries. */
  permanent?: boolean;
}

/**
 * Somewhere an alert can be pushed. Must not throw: failures are results (NTF-055). `alert` has
 * the fields; `text` is a ready message for places that show plain text.
 */
export interface NotifySink {
  deliver(alert: Notification, text: string): Promise<SinkResult>;
  /** Why it cannot work on this machine, for `agento doctor`; undefined when it can. */
  unavailable?(): string | undefined;
}

/**
 * The extension point for ways to reach a person: a type name and a function that makes a sink
 * from its settings. A plugin adds one with `ctx.register(NOTIFY_SINK_TYPES, 'my-type', factory)`;
 * it can then be used in `notify_router.sinks`, with routing, retries and delivery records.
 */
export type SinkFactory = (settings: Record<string, unknown>) => NotifySink;
export const NOTIFY_SINK_TYPES = registryKind<SinkFactory>('notify-sink');

export interface SinkDef {
  name: string;
  type: string;
  settings: Record<string, unknown>;
}

export interface NotifierSettings {
  enabled: boolean;
  routes: Record<AlertLevel, string[]>;
  sinks: SinkDef[];
  maxAttempts: number;
  /** How long continuing an alert waits for the agent's first answer. */
  continueWaitMs: number;
}

export interface NotifierDeps {
  repo: NotificationsRepo;
  jobs: JobQueue;
  store: ConversationStore;
  sinkTypes: { get(type: string): SinkFactory | undefined };
  submit(sessionId: string, command: SessionCommand, idempotencyKey: string): Promise<unknown>;
  idle(sessionId: string): Promise<void>;
  /** The agent a person's new conversation gets (their pinned one, else the default). */
  agentFor(principal: Principal): string;
  /** Tells the apps that are open now. */
  announce?(alert: Notification): void;
  clock: Clock;
  logger: Logger;
  settings: () => NotifierSettings;
}

/** A refusal the caller can show (404 for an alert that is not theirs). */
export class NotifyError extends Error {
  readonly code: 'not_found' | 'invalid';
  constructor(code: NotifyError['code'], message: string) {
    super(message);
    this.name = 'NotifyError';
    this.code = code;
  }
}

/** The text a chat or push sink sends (NTF-056). */
export function alertText(n: Pick<Notification, 'id' | 'level' | 'text'> & { source?: string }): string {
  // The answer of a scheduled task is a message, not an incident.
  if (n.source === 'schedule' && n.level === 'info') return `⏰ ${n.text}\n\nReply \`/continue ${n.id}\` to answer.`;
  return `⚠️ [${n.level.toUpperCase()}] ${n.text}\n\nReply \`/continue ${n.id}\` for full incident context.`;
}

const withTimeout = <T>(p: Promise<T>, ms: number, what: string): Promise<T> =>
  Promise.race([p, new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`${what} took longer than ${Math.round(ms / 1000)} s`)), ms).unref())]);

/**
 * Outbound alerts (spec 15 §4.5, architecture 12 §5). Every alert is stored first; it is then
 * pushed to the sinks its level routes to, each delivery recorded on its own and retried
 * through the job queue when it fails. Continuing an alert opens an incident conversation
 * owned by the person who continued it.
 */
export class Notifier {
  private readonly deps: NotifierDeps;
  private timer?: NodeJS.Timeout;

  constructor(deps: NotifierDeps) {
    this.deps = deps;
  }

  /** Why this sink cannot deliver on this machine or with these settings; undefined when it can. */
  problem(name: string): string | undefined {
    const sink = this.sink(name);
    return typeof sink === 'string' ? sink : sink.unavailable?.();
  }

  private sink(name: string): NotifySink | string {
    const def = this.deps.settings().sinks.find((s) => s.name === name);
    if (!def) return `sink '${name}' is not configured`;
    const factory = this.deps.sinkTypes.get(def.type);
    if (!factory) return `sink type '${def.type}' is not available${['telegram', 'discord'].includes(def.type) ? ' yet (it comes with that chat channel)' : ''}`;
    try {
      return factory(def.settings);
    } catch (err) {
      return `sink '${name}' is misconfigured: ${describeError(err)}`;
    }
  }

  private async attempt(n: Notification, name: string): Promise<SinkResult> {
    const sink = this.sink(name);
    if (typeof sink === 'string') return { ok: false, error: sink };
    try {
      return await withTimeout(sink.deliver(n, alertText(n)), 15_000, `sink '${name}'`);
    } catch (err) {
      return { ok: false, error: describeError(err) };
    }
  }

  /**
   * Stores the alert and pushes it (NTF-050..054). Never throws for delivery problems; the
   * result says where it went. A failed sink is retried in the background.
   */
  async notify(input: { userId: string; source: string; level: AlertLevel; text: string; handover?: string; originSessionId?: string }): Promise<{ notification: Notification; sent: string[]; failed: { sink: string; error: string; permanent?: boolean }[]; routed: boolean }> {
    const text = input.text.trim();
    if (!text) throw new NotifyError('invalid', 'the alert text is empty');
    const fields = { userId: input.userId, source: input.source, level: input.level, text, handover: input.handover?.trim() ?? '', ...(input.originSessionId ? { originSessionId: input.originSessionId } : {}) };
    const s = this.deps.settings();
    if (!s.enabled) {
      const n = await this.deps.repo.create(fields);
      this.deps.announce?.(n);
      this.deps.logger.info('alert stored, not pushed: notify_router is off', { notification: n.id, level: n.level });
      return { notification: n, sent: [], failed: [], routed: false };
    }
    const names = s.routes[fields.level] ?? [];
    // Each delivery is queued with the alert, due shortly: it is the retry if pushing now fails,
    // and the delivery itself if the process dies before pushing. A push that works cancels it.
    const retryAt = this.deps.clock.now() + 30_000;
    const { notification: n, jobIds } = await this.deps.repo.createQueued(fields, (created) =>
      names.map((sink) => ({ kind: DELIVER_JOB, payload: { notificationId: created.id, sink }, key: `notify:${created.id}:${sink}`, runAt: retryAt, maxAttempts: Math.max(1, s.maxAttempts - 1) })),
    );
    this.deps.announce?.(n);
    const sent: string[] = [];
    const failed: { sink: string; error: string; permanent?: boolean }[] = [];
    for (const [i, name] of names.entries()) {
      const r = await this.attempt(n, name);
      await this.deps.repo.setDelivery(n.id, name, r.ok ? 'sent' : 'failed', r.error);
      if (r.ok) sent.push(name);
      else {
        failed.push({ sink: name, error: r.error ?? 'failed', ...(r.permanent ? { permanent: true } : {}) });
        if (r.permanent) this.deps.logger.info('alert stored; this sink cannot show it here', { notification: n.id, sink: name, reason: r.error });
        else this.deps.logger.warn('alert not delivered', { notification: n.id, sink: name, error: r.error });
      }
      // Sent, hopeless, or retries are off: the queued job is not needed.
      if ((r.ok || r.permanent || s.maxAttempts <= 1) && jobIds[i]) await this.deps.jobs.cancel(jobIds[i]);
    }
    return { notification: n, sent, failed, routed: names.length > 0 };
  }

  /** Retries failed deliveries (job queue, backing off). Returns how many were sent. */
  async dispatch(limit = 20): Promise<number> {
    let sent = 0;
    for (const job of await this.deps.jobs.lease<{ notificationId: string; sink: string }>([DELIVER_JOB], 60_000, limit)) {
      const n = await this.deps.repo.get(job.payload.notificationId);
      if (!n) {
        await this.deps.jobs.complete(job.id);
        continue;
      }
      // Already pushed (the process died before the job was cancelled): not again.
      if ((await this.deps.repo.deliveries(n.id)).some((d) => d.sink === job.payload.sink && d.status === 'sent')) {
        await this.deps.jobs.complete(job.id);
        continue;
      }
      const r = await this.attempt(n, job.payload.sink);
      await this.deps.repo.setDelivery(n.id, job.payload.sink, r.ok ? 'sent' : 'failed', r.error);
      if (r.ok) {
        await this.deps.jobs.complete(job.id);
        sent++;
      } else if (r.permanent) await this.deps.jobs.complete(job.id);
      else await this.deps.jobs.fail(job.id, r.error ?? 'failed', Math.min(3_600_000, 60_000 * 2 ** job.attempts));
    }
    return sent;
  }

  start(intervalMs = 15_000): void {
    const loop = () => {
      void this.dispatch().catch((err: unknown) => this.deps.logger.warn('alert retries failed', { error: describeError(err) })).finally(() => {
        this.timer = setTimeout(loop, intervalMs);
        this.timer.unref();
      });
    };
    this.timer = setTimeout(loop, intervalMs);
    this.timer.unref();
  }

  stop(): void {
    clearTimeout(this.timer);
  }

  /** The caller's alert, or "not found" (anyone's with `sessions:all`). */
  async visible(id: string, principal: Principal): Promise<Notification> {
    const n = await this.deps.repo.get(id);
    if (!n || (n.userId !== principal.userId && !hasScope(principal, 'sessions:all'))) throw new NotifyError('not_found', `notification '${id}' not found`);
    return n;
  }

  /** Whether the conversation was opened from an alert with these words. */
  async openedWith(sessionId: string, text: string): Promise<boolean> {
    const words = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    const alert = await this.deps.repo.openedAs(sessionId);
    return alert !== undefined && words(alert.text) === words(text);
  }

  /**
   * Continue an alert (NTF-060, spec 15 Q7): the first call opens an incident conversation owned
   * by the caller and gives the agent the handover; later calls (or a second click at the same
   * time) get the same conversation.
   */
  async continue(id: string, principal: Principal, opts: { wait?: boolean } = {}): Promise<{ sessionId: string; alreadyActioned: boolean; reply: string | null }> {
    const { repo, store } = this.deps;
    let n = await this.visible(id, principal);
    if (n.sessionId && (await store.getSession(n.sessionId))) return { sessionId: n.sessionId, alreadyActioned: true, reply: null };
    // The answer of a scheduled task is continued where it was given: the conversation has the context.
    if (!n.sessionId && n.source === 'schedule' && n.originSessionId) {
      const origin = await store.getSession(n.originSessionId);
      if (origin && origin.state !== 'closed' && origin.ownerUserId === principal.userId) {
        await repo.claim(n.id, origin.id, principal.id);
        return { sessionId: origin.id, alreadyActioned: false, reply: n.text };
      }
    }
    const sessionId = n.sessionId ?? `ses_inc_${n.id.replace(/^ntf_/, '')}`;
    if (!n.sessionId && !(await repo.claim(n.id, sessionId, principal.id))) {
      n = (await repo.get(id)) as Notification;
      return { sessionId: n.sessionId ?? sessionId, alreadyActioned: true, reply: null };
    }
    // Whoever creates the incident conversation delivers the alert; the key decides. (Checking
    // first is not enough: a second click that read the claim before the conversation existed
    // would deliver it twice.)
    try {
      await store.createSession({ id: sessionId, ownerUserId: principal.userId, agent: this.deps.agentFor(principal), kind: 'incident', title: `Alert: ${n.text.slice(0, 60)}` });
    } catch (err) {
      if (await store.getSession(sessionId)) return { sessionId, alreadyActioned: true, reply: null };
      throw err;
    }
    const header = `[Alert ${n.id} — ${n.level}, raised by ${n.source} at ${isoSeconds(n.createdAt)}${n.originSessionId ? ` in conversation ${n.originSessionId}` : ''}]`;
    const body = n.handover || n.text;
    const text = `${header}\nThe user opened this alert to deal with it. Alert: ${n.text}${n.handover ? `\n\nWhat you noted for this moment:\n${body}` : ''}\n\nThe user reads this conversation now, so answer here; do not alert them again. Bring them up to date and help them act on it.`;
    await this.deps.submit(sessionId, { t: 'trigger_fire', jobId: n.id, source: 'notification', content: [{ type: 'text', text }], trust: principal.trust, principal }, `continue:${n.id}`);
    if (opts.wait === false) return { sessionId, alreadyActioned: false, reply: null };
    await withTimeout(this.deps.idle(sessionId), this.deps.settings().continueWaitMs, 'the agent').catch(() => undefined);
    const last = (await store.recentMessages(sessionId, 1))[0];
    const reply = last?.role === 'assistant' ? last.parts.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('') : null;
    return { sessionId, alreadyActioned: false, reply };
  }
}

/**
 * A webhook sink: POSTs the alert to a URL the operator configured (not one the model chose,
 * so it may be on the local network). `format: text` sends the alert text alone (ntfy and
 * similar); `json` sends the fields. With a `secret` the body is signed the way inbound webhooks
 * expect it, so the receiver can be another OneAgento. With an `auth` block it goes out the way every
 * other configured address is called (`Outbound`): https only, and no redirects.
 */
export function webhookSink(interpolate: (value: string) => { value: string; missing: string[] }, fetchImpl: typeof fetch = fetch, outbound?: Outbound): SinkFactory {
  return (settings) => {
    const cfg = z.object({
      url: z.string().min(1),
      format: z.enum(['json', 'text']).default('json'),
      headers: z.record(z.string(), z.string()).default({}),
      secret: z.string().min(1).optional(),
      timeout_seconds: z.number().positive().max(60).default(10),
      auth: OutboundAuth.optional(),
    }).parse(settings);
    return {
      async deliver(alert, text) {
        const url = interpolate(cfg.url);
        const headers: Record<string, string> = {};
        const secret = cfg.secret === undefined ? undefined : interpolate(cfg.secret);
        const missing = [...url.missing, ...(secret?.missing ?? [])];
        for (const [k, v] of Object.entries(cfg.headers)) {
          const r = interpolate(v);
          missing.push(...r.missing);
          headers[k] = r.value;
        }
        if (missing.length) return { ok: false, error: `missing secret(s): ${missing.join(', ')}` };
        const body = cfg.format === 'text'
          ? text
          : JSON.stringify({ id: alert.id, level: alert.level, text: alert.text, source: alert.source, createdAt: isoSeconds(alert.createdAt), continue: `/continue ${alert.id}` });
        const contentType = cfg.format === 'text' ? 'text/plain; charset=utf-8' : 'application/json';
        // The same id on every try, so that a repeat can be dropped.
        if (secret) Object.assign(headers, { 'x-agento-signature': `sha256=${createHmac('sha256', secret.value).update(body).digest('hex')}`, 'x-agento-delivery': alert.id });
        try {
          if (cfg.auth) {
            if (!outbound) return { ok: false, error: '`auth` is not available here' };
            const res = await outbound.post({ url: url.value, auth: cfg.auth, id: alert.id, body, contentType, headers, timeoutMs: cfg.timeout_seconds * 1000 });
            return res.ok ? { ok: true } : { ok: false, error: `HTTP ${res.status}` };
          }
          const res = await fetchImpl(url.value, { method: 'POST', body, signal: AbortSignal.timeout(cfg.timeout_seconds * 1000), headers: { 'content-type': contentType, ...headers } });
          return res.ok ? { ok: true } : { ok: false, error: `HTTP ${res.status}` };
        } catch (err) {
          return { ok: false, error: describeError(err) };
        }
      },
    };
  };
}

/** `notify_user` (NTF-062): alert the user now, with what to tell the agent when they open it. */
export function notifyTool(notifier: () => Notifier | undefined): ToolDefinition {
  return defineTool({
    name: 'notify_user',
    description:
      'Alert the user now, outside this conversation (their phone, chat or other configured places), when something needs their attention. ' +
      'Use it sparingly: only for what they would want to be interrupted for. user_notify_text is what they see (one or two sentences); ' +
      'agent_handover_prompt is what you want to be told when they open the alert to deal with it (context, findings, next steps).',
    input: z.object({
      user_notify_text: z.string().min(1).max(1000),
      agent_handover_prompt: z.string().max(8000).default(''),
      level: z.preprocess((v) => (typeof v === 'string' ? v.toLowerCase() : v), z.enum(ALERT_LEVELS)).default('info'),
    }),
    meta: { group: 'notify', modes: ['w'], criticality: 'low', permission: 'auto' },
    execute: async (input, ctx) => {
      const n = notifier();
      if (!n) return failure('Alerts are unavailable on this instance.');
      if (ctx.session.kind === 'incident' && (await n.openedWith(ctx.session.id, input.user_notify_text))) {
        return failure('Not sent again: the user opened this very alert and is reading here. Tell them in your answer.');
      }
      const source = ctx.session.kind === 'heartbeat' ? 'heartbeat' : ctx.session.kind === 'incident' ? 'incident' : 'agent';
      const r = await n.notify({ userId: ctx.principal.userId, source, level: input.level, text: input.user_notify_text, handover: input.agent_handover_prompt, originSessionId: ctx.session.id });
      const where = !r.routed ? 'stored for the user to see in the app; nothing is set up to push it' : r.sent.length ? `pushed to ${r.sent.join(', ')}`
        : r.failed.every((f) => f.permanent) ? 'stored for the user to see in the app; it could not be pushed' : 'stored; pushing it failed and will be retried';
      return `Alert sent (notification_id=${r.notification.id}): ${where}.${r.failed.length ? ` Failed: ${r.failed.map((f) => `${f.sink} (${f.error})`).join('; ')}.` : ''}`;
    },
  }) as ToolDefinition;
}
