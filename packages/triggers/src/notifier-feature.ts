import { z } from 'zod';
import { CLOCK, CONFIG, SECRETS, meta } from '@oneagento/config';
import type { ConfigService, Feature, SchemaRegistry } from '@oneagento/config';
import { hasScope } from '@oneagento/contracts';
import type { Principal } from '@oneagento/contracts';
import { EVENT_VERSION, newId } from '@oneagento/contracts';
import type { EngineEvent } from '@oneagento/contracts';
import { ABILITIES, AGENTS, EVENT_BUS, HUB, TOOLS } from '@oneagento/engine';
import { token } from '@oneagento/kernel';
import type { ServiceContainer } from '@oneagento/kernel';
import { Cursor, HTTP_ROUTES, HttpProblem, NextCursor, decodeCursor, openEventStream, page } from '@oneagento/server';
import type { RouteModule, Router } from '@oneagento/server';
import { CONVERSATIONS, DB, HOUSEKEEPERS, JOBS, NotificationsRepo } from '@oneagento/store';
import type { AlertLevel, Notification, NotificationStatus } from '@oneagento/store';
import { ALERT_LEVELS, NOTIFY_SINK_TYPES, NotifyError, Notifier, notifyTool, webhookSink } from './notifier.ts';
import type { NotifierSettings, SinkDef } from './notifier.ts';
import { desktopSink } from './desktop-sink.ts';
import type { DesktopSinkOptions } from './desktop-sink.ts';
import { isoSeconds } from './rules.ts';
import { ScheduleAlerts } from './schedule-alerts.ts';

export const NOTIFIER = token<Notifier>('notifier');
export const NOTIFICATIONS = token<NotificationsRepo>('notifications');

const SinkConfig = z.looseObject({
  name: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/, 'lowercase letters, digits, _ and -').meta(meta({ description: 'Name the routes use.' })),
  type: z.string().min(1).meta(meta({ description: '`desktop`, `webhook`, `telegram`, `discord`, or a type a plugin adds.' })),
});

export function registerNotifierSchema(registry: SchemaRegistry): void {
  const route = (level: string) => z.array(z.string()).default([]).meta(meta({ description: `Sinks for ${level} alerts, tried in order.` }));
  registry.section(
    'notify_router',
    z
      .object({
        enabled: z.boolean().default(false).meta(meta({ description: 'Push alerts to the sinks below. Off: alerts are only stored and shown in the apps. The `personal` profile turns it on, for this computer\'s desktop.' })),
        routes: z
          .object({ info: route('info'), warning: route('warning'), critical: route('critical') })
          .prefault({})
          .meta(meta({ description: 'Sink names per level, tried in order, e.g. {critical: [phone, ops-hook]}.' })),
        sinks: z.array(SinkConfig).default([]).meta(meta({ description: 'More places alerts can go: {name, type, …settings}. `desktop` (a notification on this computer) needs no entry. Type webhook: url, format (json|text), headers (may use ${secret:NAME}).' })),
        telegram_chat_id: z.string().default('').meta(meta({ description: 'Python setting: the sink named `telegram` sends to this chat.' })),
        discord_channel_id: z.string().default('').meta(meta({ description: 'Python setting: the sink named `discord` sends to this channel.' })),
        max_attempts: z.number().int().min(1).max(20).default(5).meta(meta({ description: 'Tries per sink before a delivery is given up.' })),
      })
      .superRefine((r, ctx) => {
        const seen = new Set<string>();
        r.sinks.forEach((s, i) => {
          if (seen.has(s.name)) ctx.addIssue({ code: 'custom', path: ['sinks', i, 'name'], message: `sink '${s.name}' is defined twice` });
          seen.add(s.name);
        });
      })
      .prefault({})
      .meta(meta({ impact: 'live', mutableBy: 'operator' })),
    'notifier',
  );
}

interface RouterConfig {
  enabled: boolean;
  routes: Record<AlertLevel, string[]>;
  sinks: ({ name: string; type: string } & Record<string, unknown>)[];
  telegram_chat_id: string;
  discord_channel_id: string;
  max_attempts: number;
}

/** Sinks by name: configured ones, plus `desktop` and Python's fixed names (telegram, discord, web_push, paired_device). */
export function notifierSettings(config: ConfigService): NotifierSettings {
  const r = config.get<RouterConfig>('notify_router');
  const sinks: SinkDef[] = r.sinks.map(({ name, type, ...settings }) => ({ name, type, settings }));
  const named = new Set(sinks.map((s) => s.name));
  const telegram: SinkDef = { name: 'telegram', type: 'telegram', settings: { chat_id: r.telegram_chat_id } };
  const builtin: SinkDef[] = [
    { name: 'desktop', type: 'desktop', settings: {} },
    telegram,
    { name: 'discord', type: 'discord', settings: { channel_id: r.discord_channel_id } },
    { name: 'web_push', type: 'web_push', settings: {} },
    { name: 'paired_device', type: 'paired_device', settings: {} },
  ];
  let { enabled, routes } = r;
  // NTF-063: a Python config with only heartbeat.notify_channel "tg-<chat>" routes everything to that chat.
  const legacy = config.get<string | undefined>('heartbeat.notify_channel') ?? '';
  if (!enabled && !r.telegram_chat_id && ALERT_LEVELS.every((l) => !routes[l].length) && legacy.startsWith('tg-')) {
    enabled = true;
    telegram.settings = { chat_id: legacy.slice(3) };
    routes = { info: ['telegram'], warning: ['telegram'], critical: ['telegram'] };
  }
  return { enabled, routes, sinks: [...sinks, ...builtin.filter((b) => !named.has(b.name))], maxAttempts: r.max_attempts, continueWaitMs: 120_000 };
}

function service(services: ServiceContainer): Notifier {
  const n = services.tryGet(NOTIFIER);
  if (!n) throw new HttpProblem(503, 'Service Unavailable', 'alerts are not available (the database is unavailable)', { code: 'unavailable' });
  return n;
}

function translate(err: unknown): never {
  if (err instanceof NotifyError) throw new HttpProblem(err.code === 'not_found' ? 404 : 422, err.code === 'not_found' ? 'Not Found' : 'Unprocessable Content', err.message, { code: err.code });
  throw err;
}

const ownerFilter = (p: Principal) => (hasScope(p, 'sessions:all') ? {} : { userId: p.userId });

const NotificationView = z.object({
  id: z.string(), userId: z.string(), source: z.string(), level: z.enum(ALERT_LEVELS), text: z.string(), handover: z.string(), status: z.enum(['unread', 'read', 'actioned']),
  originSessionId: z.string().optional(), sessionId: z.string().optional(), actionedBy: z.string().optional(), createdAt: z.number().int(), actionedAt: z.number().int().optional(),
});
const DeliveryView = z.object({ sink: z.string(), status: z.enum(['pending', 'sent', 'failed']), attempts: z.number().int(), error: z.string().optional(), updatedAt: z.number().int() });

async function continueAsCaller(services: ServiceContainer, principal: Principal, id: string, wait: boolean) {
  if (!hasScope(principal, 'chat:send')) throw new HttpProblem(403, 'Forbidden', 'continuing an alert starts a conversation, which this credential may not do', { code: 'forbidden' });
  return service(services).continue(id, principal, { wait }).catch(translate);
}

export const notificationRoutes: RouteModule = (router, services) => {
  router.add({
    method: 'GET', path: '/api/v2/notifications', scope: 'notifications:read', errors: [503], summary: 'Alerts: yours, or everyone\'s with sessions:all; newest first',
    query: z.object({ status: z.enum(['unread', 'read', 'actioned']).optional(), source: z.string().optional(), limit: z.coerce.number().int().min(1).max(100).default(30), offset: z.coerce.number().int().min(0).default(0), cursor: Cursor }),
    response: z.object({ notifications: z.array(NotificationView), total: z.number().int(), nextCursor: NextCursor }),
    handler: async ({ principal, query }) => {
      service(services);
      const { items, total } = await services.get(NOTIFICATIONS).list({ ...ownerFilter(principal), ...(query.status ? { status: query.status } : {}), ...(query.source ? { source: query.source } : {}), limit: query.limit + 1, ...(query.cursor ? { before: decodeCursor(query.cursor) } : { offset: query.offset }) });
      const { rows, nextCursor } = page(items, query.limit, (n) => [n.createdAt, n.id]);
      return { notifications: rows, total, nextCursor };
    },
  });
  router.add({
    method: 'GET', path: '/api/v2/notifications/stream', scope: 'notifications:read', produces: 'text/event-stream', summary: 'Your new alerts as Server-Sent Events, as they are raised',
    description: 'For apps that show their own notifications (a browser tab, a phone, another program). Each is `event: notification.created` with the alert in `data`. Only alerts from now on: get the earlier ones with `GET /api/v2/notifications?status=unread`. The WebSocket sends the same after an `alerts` frame.',
    handler: ({ req, reply, principal, clientHost }) => {
      const stream = openEventStream({ req, reply, principal, clientHost }, services);
      // Remote too: the alert may be raised by another replica.
      stream.onClose(services.get(EVENT_BUS).subscribeAll((e) => {
        if (e.type === 'notification.created' && e.payload.userId === principal.userId) stream.send(e.type, e.payload);
      }, { remote: true }));
    },
  });
  router.add({
    method: 'GET', path: '/api/v2/notifications/:id', scope: 'notifications:read', errors: [503], summary: 'One alert, with where it was delivered',
    response: NotificationView.extend({ deliveries: z.array(DeliveryView) }),
    handler: async ({ principal, params }) => {
      const n = await service(services).visible(params.id ?? '', principal).catch(translate);
      const deliveries = (await services.get(NOTIFICATIONS).deliveries(n.id)).map(({ notificationId: _id, ...d }) => d);
      return { ...n, deliveries };
    },
  });
  router.add({
    method: 'POST', path: '/api/v2/notifications/:id/read', scope: 'notifications:read', status: 204, errors: [503], summary: 'Mark an alert read',
    handler: async ({ principal, params }) => {
      const n = await service(services).visible(params.id ?? '', principal).catch(translate);
      await services.get(NOTIFICATIONS).markRead(n.id);
    },
  });
  router.add({
    method: 'POST', path: '/api/v2/notifications/:id/continue', scope: 'notifications:read', errors: [403, 503],
    summary: 'Deal with an alert: opens (or reopens) its incident conversation, owned by you, and gives the agent the handover',
    query: z.object({ wait: z.enum(['true', 'false']).default('true') }),
    response: z.object({ sessionId: z.string(), alreadyActioned: z.boolean(), reply: z.string().nullable() }),
    handler: ({ principal, params, query }) => continueAsCaller(services, principal, params.id ?? '', query.wait === 'true'),
  });
};

export function v1Notification(n: Notification, deliveries: { status: string; sink: string; error?: string }[]) {
  const failed = deliveries.filter((d) => d.status === 'failed');
  return {
    notification_id: n.id, source: n.source, level: n.level, user_notify_text: n.text, agent_handover_prompt: n.handover, status: n.status,
    delivered: deliveries.some((d) => d.status === 'sent'), delivery_error: failed.length ? failed.map((d) => `${d.sink}: ${d.error ?? 'failed'}`).join('; ') : null,
    origin_session_id: n.originSessionId ?? null, session_id: n.sessionId ?? null, created_at: isoSeconds(n.createdAt), actioned_at: n.actionedAt !== undefined ? isoSeconds(n.actionedAt) : null,
  };
}

/** `/engine/db/notifications*` with Python's answers (NTF-137, NTF-060), for the web app's Automations page. */
export function notificationV1Routes(router: Router, services: ServiceContainer): void {
  router.add({
    method: 'GET', path: '/engine/db/notifications', scope: 'notifications:read', summary: 'v1: alerts, newest first, paged',
    query: z.object({ status: z.enum(['unread', 'read', 'actioned']).optional(), source: z.string().optional(), page: z.coerce.number().int().default(1), page_size: z.coerce.number().int().default(30) }),
    handler: async ({ principal, query }) => {
      service(services);
      const page = Math.max(1, query.page);
      const size = Math.min(Math.max(1, query.page_size), 100);
      const repo = services.get(NOTIFICATIONS);
      const { items, total } = await repo.list({ ...ownerFilter(principal), ...(query.status ? { status: query.status as NotificationStatus } : {}), ...(query.source ? { source: query.source } : {}), limit: size, offset: (page - 1) * size });
      const notifications = await Promise.all(items.map(async (n) => v1Notification(n, await repo.deliveries(n.id))));
      return { notifications, total, page, pages: Math.max(1, Math.ceil(total / size)) };
    },
  });
  router.add({
    method: 'POST', path: '/engine/db/notifications/:id/continue', scope: 'notifications:read', summary: 'v1: continue an alert in its incident conversation',
    handler: async ({ principal, params }) => {
      const r = await continueAsCaller(services, principal, params.id ?? '', true);
      return { session_id: r.sessionId, already_actioned: r.alreadyActioned, reply: r.reply };
    },
  });
}

/**
 * Alerts (spec 15 §4.5, architecture 12 §5): the notifier, its sink types (webhook built in;
 * channels add theirs with `ctx.register(NOTIFY_SINK_TYPES, type, factory)`), `notify_user`,
 * routes, and retries of failed deliveries.
 */
export function notifierFeature(options: { fetch?: typeof fetch; desktop?: DesktopSinkOptions } = {}): Feature {
  let scheduleAlerts: ScheduleAlerts | undefined;
  return {
    name: 'notifier',
    schema: registerNotifierSchema,
    plugin: {
      name: 'notifier',
      requires: ['engine', 'server'],
      setup(ctx) {
        const s = ctx.services;
        ctx.register(NOTIFY_SINK_TYPES, 'webhook', (settings) => webhookSink((v) => s.get(SECRETS).interpolate(v), options.fetch)(settings));
        ctx.register(NOTIFY_SINK_TYPES, 'desktop', desktopSink(options.desktop));
        const sinkTypes = ctx.registry(NOTIFY_SINK_TYPES);
        s.provide(NOTIFICATIONS, (c) => new NotificationsRepo(c.get(DB), () => c.get(CLOCK).now()));
        s.provide(NOTIFIER, (c) => {
          const hub = c.get(HUB);
          const agents = c.get(AGENTS);
          return new Notifier({
            repo: c.get(NOTIFICATIONS), jobs: c.get(JOBS), store: c.get(CONVERSATIONS), sinkTypes, clock: c.get(CLOCK), logger: ctx.logger,
            submit: (id, command, key) => hub.submit(id, command, key), idle: (id) => hub.idle(id),
            agentFor: (p) => (p.agentPin && agents.has(p.agentPin) ? p.agentPin : agents.defaultId),
            settings: () => notifierSettings(c.get(CONFIG)),
            announce: ({ id, userId, source, level, text, originSessionId, createdAt }) => c.get(EVENT_BUS).publish({
              v: EVENT_VERSION, id: newId('evt', createdAt), seq: 0, sessionId: originSessionId ?? 'alerts', ts: createdAt, type: 'notification.created',
              payload: { id, userId, source, level, text, createdAt, ...(originSessionId ? { originSessionId } : {}) },
            } as EngineEvent),
          });
        });
        ctx.register(HOUSEKEEPERS, 'notifications', {
          eraseUser: async (userId) => (s.has(DB) ? s.get(NOTIFICATIONS).deleteForUser(userId) : 0),
          // Unlinks, removes nothing (spec 09 D4); the erasure report counts the alerts unlinked.
          eraseSession: async (sessionId) => (s.has(DB) ? s.get(NOTIFICATIONS).forgetSession(sessionId) : 0),
          sweep: async (now, r) => (s.has(DB) && r.notificationsDays > 0 ? s.get(NOTIFICATIONS).deleteBefore(now - r.notificationsDays * 86_400_000) : 0),
        });
        ctx.register(ABILITIES, 'alerts', {
          title: 'Alerts', about: 'you reach the owner when no chat is open: on the desktop, in Telegram or Discord, or at any web address such as a phone push service.', tools: ['notify_user'],
          state: () => {
            const { enabled, routes } = notifierSettings(s.get(CONFIG));
            const used = [...new Set(ALERT_LEVELS.flatMap((l) => routes[l]))];
            return enabled && used.length ? { on: true, detail: `They go to: ${used.join(', ')}.` } : { on: false, detail: 'Alerts are stored, and shown when a chat is opened, but they are not sent anywhere.' };
          },
          setup: 'set notify_router: { enabled: true, routes: { info: [desktop], warning: [desktop], critical: [desktop] } }; the places are desktop, telegram (with telegram_chat_id), discord (with discord_channel_id) and those under sinks.',
        });
        ctx.register(HTTP_ROUTES, 'notifications', notificationRoutes);
        ctx.register(HTTP_ROUTES, 'notifications-compat-v1', (router, c) => {
          if (c.get(CONFIG).get<boolean>('server.compat_v1') === false) return;
          notificationV1Routes(router, c);
        });
        ctx.onStart(() => {
          if (!s.has(DB)) {
            ctx.diagnostics.failed('alerts need the database, which is unavailable');
            return;
          }
          s.get(TOOLS).add(notifyTool(() => s.tryGet(NOTIFIER)), { source: 'builtin:notifier', priority: 20 });
          s.get(NOTIFIER).start();
          const bus = s.get(EVENT_BUS);
          scheduleAlerts = new ScheduleAlerts({
            subscribeAll: (listener) => bus.subscribeAll(listener), hasAudience: (id) => bus.hasAudience(id), logger: ctx.logger,
            ownerOf: async (id) => (await s.get(CONVERSATIONS).getSession(id))?.ownerUserId,
            notify: (alert) => s.get(NOTIFIER).notify(alert), enabled: () => s.get(CONFIG).get<string | undefined>('scheduler.alert_results') !== 'never',
          });
          scheduleAlerts.start();
        });
        ctx.onStop(() => {
          scheduleAlerts?.stop();
          s.tryGet(NOTIFIER)?.stop();
        });
        ctx.onCheck(() => {
          if (!s.has(DB)) {
            ctx.diagnostics.failed('alerts need the database, which is unavailable');
            return;
          }
          const st = notifierSettings(s.get(CONFIG));
          if (!st.enabled) {
            ctx.diagnostics.ok('alerts are stored and shown in the apps; pushing is off (notify_router.enabled)');
            return;
          }
          const used = [...new Set(ALERT_LEVELS.flatMap((l) => st.routes[l]))];
          const broken = used.flatMap((name) => {
            const def = st.sinks.find((x) => x.name === name);
            if (!def) return [`'${name}' is not configured`];
            return sinkTypes.get(def.type) ? [] : [`'${name}' needs sink type '${def.type}', which is not available`];
          });
          if (broken.length) ctx.diagnostics.degraded(`some alert routes cannot deliver: ${broken.join('; ')}`, { fix: { kind: 'config', path: 'notify_router', hint: 'configure the sink under notify_router.sinks, or take it out of notify_router.routes' } });
          else {
            // A server or container without a desktop is not a fault: the alerts are in the apps.
            const notes = used.flatMap((name) => { const why = s.get(NOTIFIER).problem(name); return why ? [`${name} not possible: ${why}`] : []; });
            const works = used.filter((name) => !s.get(NOTIFIER).problem(name));
            ctx.diagnostics.ok(`${works.length ? `pushing alerts to ${works.join(', ')}` : 'alerts are stored and shown in the apps'}${used.length ? '' : ' (no routes)'}${notes.length ? ` (${notes.join('; ')})` : ''}`);
          }
        });
      },
    },
  };
}
