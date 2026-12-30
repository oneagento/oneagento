import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeClock, testDsn } from '@oneagento/testkit';
import { silentLogger } from '@oneagento/kernel';
import { Principal } from '@oneagento/contracts';
import type { SessionCommand } from '@oneagento/contracts';
import { ConversationStore, JobQueue, NotificationsRepo, migrate, openDb } from '@oneagento/store';
import type { Db } from '@oneagento/store';
import { Outbound, newSignatureSecret, signatureHeaders } from '@oneagento/auth';
import { DELIVER_JOB, Notifier, alertText, notifyTool, webhookSink } from '../src/notifier.ts';
import { signatureValid } from '../src/inbound.ts';
import { notifierSettings, v1Notification } from '../src/notifier-feature.ts';
import type { NotifierSettings, NotifySink, SinkFactory } from '../src/notifier.ts';

const person = (userId: string, extra: Partial<Principal> = {}) =>
  Principal.parse({ id: `p:${userId}`, kind: 'operator', userId, role: 'member', scopes: ['chat:send', 'notifications:read'], trust: 'trusted', memoryMode: 'private', ...extra });

let db: Db;
let clock: FakeClock;
let repo: NotificationsRepo;
let jobs: JobQueue;
let store: ConversationStore;
let settings: NotifierSettings;
let pushed: { sink: string; text: string }[];
let phoneUp: boolean;
let submitted: { sessionId: string; command: SessionCommand; key: string }[];
let notifier: Notifier;
let announced: string[];

beforeEach(async () => {
  db = openDb({ dsn: testDsn() });
  expect((await migrate(db)).error).toBeUndefined();
  clock = new FakeClock(Date.parse('2026-12-03T08:00:00Z'));
  repo = new NotificationsRepo(db, () => clock.now());
  jobs = new JobQueue(db, clock);
  store = new ConversationStore(db, () => clock.now());
  pushed = [];
  announced = [];
  submitted = [];
  phoneUp = true;
  const types: Record<string, SinkFactory> = {
    memo: (cfg): NotifySink => ({ deliver: async (_n, text) => { pushed.push({ sink: String(cfg.label), text }); return { ok: true }; } }),
    phone: (): NotifySink => ({ deliver: async (_n, text) => (phoneUp ? (pushed.push({ sink: 'phone', text }), { ok: true }) : { ok: false, error: 'phone offline' }) }),
    nodesk: (): NotifySink => ({ unavailable: () => 'no desktop here', deliver: async () => ({ ok: false, permanent: true, error: 'no desktop here' }) }),
    broken: (): NotifySink => ({ deliver: async () => { throw new Error('boom'); } }),
  };
  settings = {
    enabled: true, maxAttempts: 3, continueWaitMs: 1000,
    routes: { info: ['desk'], warning: ['desk', 'phone'], critical: ['phone', 'nowhere', 'tg', 'bad'] },
    sinks: [
      { name: 'desk', type: 'memo', settings: { label: 'desk' } },
      { name: 'phone', type: 'phone', settings: {} },
      { name: 'tg', type: 'telegram', settings: {} },
      { name: 'bad', type: 'broken', settings: {} },
    ],
  };
  notifier = new Notifier({
    repo, jobs, store, clock, logger: silentLogger, settings: () => settings, sinkTypes: { get: (t) => types[t] }, agentFor: (p) => p.agentPin ?? 'assistant',
    submit: async (sessionId, command, key) => {
      submitted.push({ sessionId, command, key });
      await store.appendMessage({ sessionId, role: 'assistant', parts: [{ type: 'text', text: 'Here is what happened with the backup.' }] });
    },
    idle: async () => undefined, announce: (n) => void announced.push(n.id),
  });
});
afterEach(async () => {
  await db.destroy();
});

function must<T>(x: T | undefined): T {
  if (x === undefined) throw new Error('expected a value');
  return x;
}

describe('notifier (spec 15 §4.5)', () => {
  it('announces every alert to open apps once, pushed or not', async () => {
    const a = await notifier.notify({ userId: 'u1', source: 'agent', level: 'info', text: 'one' });
    settings.enabled = false;
    const b = await notifier.notify({ userId: 'u1', source: 'agent', level: 'info', text: 'two' });
    expect(announced).toEqual([a.notification.id, b.notification.id]);
  });

  it('does not retry a sink that cannot work here, and says why', async () => {
    settings.sinks.push({ name: 'desktop', type: 'nodesk', settings: {} });
    settings.routes.info = ['desktop'];
    const r = await notifier.notify({ userId: 'u1', source: 'agent', level: 'info', text: 'hello' });
    expect(r.failed).toEqual([{ sink: 'desktop', error: 'no desktop here', permanent: true }]);
    clock.advance(24 * 3_600_000);
    expect(await notifier.dispatch()).toBe(0);
    expect(await repo.deliveries(r.notification.id)).toMatchObject([{ sink: 'desktop', status: 'failed', attempts: 1 }]);
    expect([notifier.problem('desktop'), notifier.problem('desk'), notifier.problem('nowhere')]).toEqual(['no desktop here', undefined, "sink 'nowhere' is not configured"]);
  });

  it('the answer of a scheduled task reads as a message and is continued in its own conversation', async () => {
    await store.createSession({ id: 'ses_plan', ownerUserId: 'u1', agent: 'assistant' });
    const r = await notifier.notify({ userId: 'u1', source: 'schedule', level: 'info', text: 'Drink water.', originSessionId: 'ses_plan' });
    expect(pushed[0]?.text).toBe(`⏰ Drink water.\n\nReply \`/continue ${r.notification.id}\` to answer.`);
    expect(await notifier.continue(r.notification.id, person('u1'))).toEqual({ sessionId: 'ses_plan', alreadyActioned: false, reply: 'Drink water.' });
    expect(await notifier.continue(r.notification.id, person('u1'))).toMatchObject({ sessionId: 'ses_plan', alreadyActioned: true });
    expect(submitted).toEqual([]);
  });

  it('TST-1097 stores every alert, then pushes it to the sinks routed for its level, recording each', async () => {
    const r = await notifier.notify({ userId: 'u1', source: 'heartbeat', level: 'warning', text: ' Disk 91% full ', handover: 'df showed /var at 91%', originSessionId: 's1' });
    expect(r.sent).toEqual(['desk', 'phone']);
    expect(r.notification).toMatchObject({ userId: 'u1', source: 'heartbeat', level: 'warning', text: 'Disk 91% full', status: 'unread', originSessionId: 's1' });
    expect(pushed[0]?.text).toBe(`⚠️ [WARNING] Disk 91% full\n\nReply \`/continue ${r.notification.id}\` for full incident context.`);
    expect((await repo.deliveries(r.notification.id)).map((d) => [d.sink, d.status, d.attempts])).toEqual([['desk', 'sent', 1], ['phone', 'sent', 1]]);
    expect(alertText({ id: 'x', level: 'critical', text: 'y' })).toMatch(/^⚠️ \[CRITICAL\] y/);
  });

  it('TST-1090 TST-1091 TST-1092 TST-1103 TST-1104: routes by level, reports each sink, and counts as delivered when any sink got it', async () => {
    settings.routes = { info: ['desk'], warning: [], critical: ['desk', 'phone'] };
    const v1 = async (id: string) => v1Notification(must(await repo.get(id)), await repo.deliveries(id));
    const critical = await notifier.notify({ userId: 'u1', source: 'agent', level: 'critical', text: 'Prod is down' });
    expect(critical).toMatchObject({ sent: ['desk', 'phone'], failed: [], routed: true });
    const info = await notifier.notify({ userId: 'u1', source: 'agent', level: 'info', text: 'Backup done' });
    expect(info).toMatchObject({ sent: ['desk'], failed: [], routed: true });
    expect(pushed.map((p) => p.sink)).toEqual(['desk', 'phone', 'desk']);
    // A level with no route tries no sink, and is stored as not delivered.
    const warning = await notifier.notify({ userId: 'u1', source: 'agent', level: 'warning', text: 'Disk 80%' });
    expect(warning).toMatchObject({ sent: [], failed: [], routed: false });
    expect(await v1(warning.notification.id)).toMatchObject({ delivered: false, delivery_error: null });
    // One sink down: still delivered, and the failure is recorded by name.
    phoneUp = false;
    const partly = await notifier.notify({ userId: 'u1', source: 'agent', level: 'critical', text: 'Prod is down again' });
    expect(partly).toMatchObject({ sent: ['desk'], failed: [{ sink: 'phone', error: 'phone offline' }] });
    expect(await v1(partly.notification.id)).toMatchObject({ delivered: true, delivery_error: 'phone: phone offline' });
  });

  it('TST-1094 TST-1095 TST-1096: Python\'s four sink names always exist; push and paired-device report why they did not deliver', async () => {
    const config = { get: (path: string) => (path === 'notify_router' ? { enabled: true, routes: { info: [], warning: [], critical: ['telegram', 'discord', 'web_push', 'paired_device'] }, sinks: [], telegram_chat_id: '', discord_channel_id: '', max_attempts: 3 } : undefined) } as unknown as Parameters<typeof notifierSettings>[0];
    settings = notifierSettings(config);
    expect(settings.sinks.map((s) => s.name)).toEqual(['desktop', 'telegram', 'discord', 'web_push', 'paired_device']);
    const r = await notifier.notify({ userId: 'u1', source: 'agent', level: 'critical', text: 'x' });
    expect(r.sent).toEqual([]);
    expect(r.failed.map((f) => f.sink)).toEqual(['telegram', 'discord', 'web_push', 'paired_device']);
    for (const f of r.failed) expect(f.error).toMatch(/^sink type .* is not available/);
  });

  it('TST-1093 never throws for a sink: unknown, unavailable or failing sinks are results (NTF-053, NTF-055)', async () => {
    const r = await notifier.notify({ userId: 'u1', source: 'agent', level: 'critical', text: 'Prod is down' });
    expect(r.sent).toEqual(['phone']);
    expect(r.failed).toEqual([
      { sink: 'nowhere', error: "sink 'nowhere' is not configured" },
      { sink: 'tg', error: "sink type 'telegram' is not available yet (it comes with that chat channel)" },
      { sink: 'bad', error: 'boom' },
    ]);
  });

  it('retries a failed delivery in the background until it gets through', async () => {
    phoneUp = false;
    const r = await notifier.notify({ userId: 'u1', source: 'agent', level: 'warning', text: 'Build failed' });
    expect(r.failed).toEqual([{ sink: 'phone', error: 'phone offline' }]);
    expect(await notifier.dispatch()).toBe(0); // not before its retry time
    phoneUp = true;
    await clock.advance(31_000);
    expect(await notifier.dispatch()).toBe(1);
    expect((await repo.deliveries(r.notification.id)).find((d) => d.sink === 'phone')).toMatchObject({ status: 'sent', attempts: 2 });
    expect(await jobs.lease([DELIVER_JOB], 1000, 10)).toEqual([]);
  });

  it('a crash never loses an alert\'s push, and does not push it twice once it was recorded (G5)', async () => {
    settings.routes = { info: ['desk'], warning: [], critical: [] };
    // Died right after storing it, before pushing: the delivery queued with it does the push.
    const { notification } = await repo.createQueued({ userId: 'u1', source: 'agent', level: 'info', text: 'Backup done', handover: '' }, (n) => [
      { kind: DELIVER_JOB, payload: { notificationId: n.id, sink: 'desk' }, key: `notify:${n.id}:desk`, runAt: clock.now() + 30_000, maxAttempts: 2 },
    ]);
    await clock.advance(31_000);
    expect(await notifier.dispatch()).toBe(1);
    expect(pushed.map((p) => p.text)).toEqual([expect.stringContaining('Backup done')]);
    expect((await repo.deliveries(notification.id)).map((d) => d.status)).toEqual(['sent']);
    // Died after pushing and recording it, before its queued job was cancelled: not pushed again.
    const dying = new Notifier({
      repo, jobs: Object.assign(Object.create(jobs) as JobQueue, { cancel: async () => { throw new Error('process died'); } }), store, clock, logger: silentLogger, settings: () => settings,
      sinkTypes: { get: () => (): NotifySink => ({ deliver: async (_n, text) => { pushed.push({ sink: 'desk', text }); return { ok: true }; } }) },
      agentFor: () => 'assistant', submit: async () => undefined, idle: async () => undefined,
    });
    await expect(dying.notify({ userId: 'u1', source: 'agent', level: 'info', text: 'Disk ok' })).rejects.toThrow(/process died/);
    await clock.advance(31_000);
    expect(await notifier.dispatch()).toBe(0);
    expect(pushed.filter((p) => p.text.includes('Disk ok'))).toHaveLength(1);
    expect(await jobs.lease([DELIVER_JOB], 1000, 10)).toEqual([]);
  });

  it('TST-1102 only stores alerts while pushing is off, and refuses empty ones', async () => {
    settings.enabled = false;
    const r = await notifier.notify({ userId: 'u1', source: 'agent', level: 'critical', text: 'x' });
    expect(r).toMatchObject({ routed: false, sent: [] });
    expect(v1Notification(must(await repo.get(r.notification.id)), [])).toMatchObject({ delivered: false, status: 'unread' });
    expect(pushed).toEqual([]);
    expect(await repo.deliveries(r.notification.id)).toEqual([]);
    await expect(notifier.notify({ userId: 'u1', source: 'agent', level: 'info', text: '  ' })).rejects.toThrow(/empty/);
  });

  it('continues an alert once, in an incident conversation owned by whoever continued it (NTF-060)', async () => {
    const { notification } = await notifier.notify({ userId: 'u1', source: 'heartbeat', level: 'warning', text: 'Backup failed', handover: 'The 02:00 backup exited 1: disk full on /backup.' });
    const alice = person('u1');
    // Two clicks at once: one conversation.
    const [a, b] = await Promise.all([notifier.continue(notification.id, alice), notifier.continue(notification.id, alice)]);
    expect([a.alreadyActioned, b.alreadyActioned].sort()).toEqual([false, true]);
    expect(a.sessionId).toBe(b.sessionId);
    const first = a.alreadyActioned ? b : a;
    expect(first.reply).toBe('Here is what happened with the backup.');
    expect(await store.getSession(first.sessionId)).toMatchObject({ kind: 'incident', ownerUserId: 'u1', title: 'Alert: Backup failed' });
    expect(submitted).toHaveLength(1);
    expect(submitted[0]?.command).toMatchObject({ t: 'trigger_fire', source: 'notification', trust: 'trusted', principal: { userId: 'u1' } });
    expect(JSON.stringify(submitted[0]?.command)).toContain('disk full on /backup');
    expect(await repo.get(notification.id)).toMatchObject({ status: 'actioned', sessionId: first.sessionId, actionedBy: 'p:u1' });
    expect(await notifier.continue(notification.id, alice)).toEqual({ sessionId: first.sessionId, alreadyActioned: true, reply: null });
    // Someone else's alert is not found, unless they may see all conversations.
    await expect(notifier.continue(notification.id, person('u2'))).rejects.toThrow(/not found/);
    expect((await notifier.continue(notification.id, person('u2', { scopes: ['sessions:all', 'chat:send'] }))).sessionId).toBe(first.sessionId);
  });

  it('does not send an alert again from the conversation that was opened from it', async () => {
    const { notification } = await notifier.notify({ userId: 'u1', source: 'agent', level: 'info', text: 'hello joy!', handover: 'Send the user "hello joy".' });
    const { sessionId } = await notifier.continue(notification.id, person('u1'));
    expect(JSON.stringify(submitted[0]?.command)).toContain('answer here; do not alert them again');
    const tool = notifyTool(() => notifier);
    const send = async (text: string, id = sessionId) => tool.execute(tool.input.parse({ user_notify_text: text }), { session: await store.getSession(id), principal: person('u1') } as never);
    const before = pushed.length;
    expect(await send('Hello Joy')).toMatchObject({ status: 'error' });
    expect(pushed).toHaveLength(before);
    // Something else that comes up there later is news.
    expect(await send('The disk is full again.')).toMatch(/^Alert sent/);
    // The same words from another conversation too.
    const other = await store.createSession({ ownerUserId: 'u1', agent: 'assistant' });
    expect(await send('hello joy', other.id)).toMatch(/^Alert sent/);
  });

  it('a second click that read the claim before the conversation existed does not deliver the alert again', async () => {
    const { notification } = await notifier.notify({ userId: 'u1', source: 'heartbeat', level: 'warning', text: 'Backup failed' });
    // The first click claimed the alert and created the conversation, and is about to deliver it.
    const sessionId = `ses_inc_${notification.id.replace(/^ntf_/, '')}`;
    expect(await repo.claim(notification.id, sessionId, 'p:u1')).toBe(true);
    await store.createSession({ id: sessionId, ownerUserId: 'u1', agent: 'assistant', kind: 'incident', title: 'Alert: Backup failed' });
    // The second click's first look came before that conversation existed.
    let looks = 0;
    const lagging = Object.assign(Object.create(store) as ConversationStore, {
      getSession: async (id: string) => (looks++ === 0 ? undefined : store.getSession(id)),
    });
    const second = new Notifier({
      repo, jobs, store: lagging, clock, logger: silentLogger, settings: () => settings, sinkTypes: { get: () => undefined },
      agentFor: () => 'assistant', submit: async (sid, command, key) => void submitted.push({ sessionId: sid, command, key }), idle: async () => undefined,
    });
    expect(await second.continue(notification.id, person('u1'))).toEqual({ sessionId, alreadyActioned: true, reply: null });
    expect(submitted).toEqual([]);
  });
});

describe('webhook sink', () => {
  const secrets = (v: string) => ({ value: v.replace('${secret:HOOK_TOKEN}', 's3cret'), missing: v.includes('${secret:NOPE}') ? ['NOPE'] : [] });
  const alert = { id: 'ntf_1', userId: 'u', source: 'heartbeat', level: 'critical' as const, text: 'Prod is down', handover: '', status: 'unread' as const, createdAt: Date.parse('2026-12-03T08:00:00Z') };

  it('posts JSON or plain text, with secret headers, and reports HTTP failures', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    let status = 200;
    const fake = (async (url: string, init: RequestInit) => { calls.push({ url, init }); return new Response('', { status }); }) as unknown as typeof fetch;
    const json = webhookSink(secrets, fake)({ url: 'https://hooks.example.com/a', headers: { authorization: 'Bearer ${secret:HOOK_TOKEN}' } });
    expect(await json.deliver(alert, 'ignored')).toEqual({ ok: true });
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ id: 'ntf_1', level: 'critical', text: 'Prod is down', source: 'heartbeat', createdAt: '2026-12-03T08:00:00Z', continue: '/continue ntf_1' });
    expect((calls[0]?.init.headers as Record<string, string>).authorization).toBe('Bearer s3cret');
    const text = webhookSink(secrets, fake)({ url: 'http://192.168.1.10/ntfy/alerts', format: 'text' });
    status = 503;
    expect(await text.deliver(alert, '⚠️ [CRITICAL] Prod is down')).toEqual({ ok: false, error: 'HTTP 503' });
    expect(calls[1]?.init.body).toBe('⚠️ [CRITICAL] Prod is down');
    const missing = webhookSink(secrets, fake)({ url: 'https://x', headers: { a: '${secret:NOPE}' } });
    expect(await missing.deliver(alert, '')).toEqual({ ok: false, error: 'missing secret(s): NOPE' });
    expect(calls).toHaveLength(2);
    expect(() => webhookSink(secrets, fake)({ format: 'xml' })).toThrow();
    // Signed the way our own inbound webhooks check it.
    status = 200;
    const signed = webhookSink(secrets, fake)({ url: 'https://other.example.com/api/v2/hooks/alerts', secret: '${secret:HOOK_TOKEN}' });
    expect(await signed.deliver(alert, '')).toEqual({ ok: true });
    const sent = calls[2]?.init;
    const headers = sent?.headers as Record<string, string>;
    expect(signatureValid('s3cret', Buffer.from(String(sent?.body)), headers['x-agento-signature'])).toBe(true);
    expect(signatureValid('other', Buffer.from(String(sent?.body)), headers['x-agento-signature'])).toBe(false);
    expect(headers['x-agento-delivery']).toBe('ntf_1');
    expect(await webhookSink(secrets, fake)({ url: 'https://x', secret: '${secret:NOPE}' }).deliver(alert, '')).toEqual({ ok: false, error: 'missing secret(s): NOPE' });
  });

  it('proves who it is with an auth block, next to the older signature', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fake = (async (url: URL, init: RequestInit) => { calls.push({ url: String(url), init }); return new Response('', { status: 202 }); }) as unknown as typeof fetch;
    const never = (() => Promise.reject(new Error('went out without auth'))) as unknown as typeof fetch;
    const key = newSignatureSecret();
    const outbound = new Outbound({ interpolate: (v) => (v === '${secret:HOOK}' ? { value: key, missing: [] } : secrets(v)), identity: () => undefined, now: () => alert.createdAt, fetch: fake });
    const auth = { mode: 'signature', secret: '${secret:HOOK}' };
    const sink = webhookSink(secrets, never, outbound)({ url: 'https://hooks.example.com/a', secret: '${secret:HOOK_TOKEN}', auth });
    expect(await sink.deliver(alert, '')).toEqual({ ok: true });
    const headers = calls[0]?.init.headers as Record<string, string>;
    const body = String(calls[0]?.init.body);
    expect(headers).toMatchObject(signatureHeaders([key], { id: 'ntf_1', body, now: alert.createdAt }));
    expect(signatureValid('s3cret', Buffer.from(body), headers['x-agento-signature'])).toBe(true);
    // Once it proves who it is, the way there has to be safe as well.
    expect(await webhookSink(secrets, never, outbound)({ url: 'http://192.168.1.10/a', auth }).deliver(alert, '')).toMatchObject({ ok: false, error: expect.stringContaining('https://') });
    expect(await webhookSink(secrets, never)({ url: 'https://hooks.example.com/a', auth }).deliver(alert, '')).toMatchObject({ ok: false });
    expect(() => webhookSink(secrets, never, outbound)({ url: 'https://x', auth: { mode: 'signature' } })).toThrow(/needs secret/);
    expect(calls).toHaveLength(1);
  });
});

describe('notify_router settings', () => {
  const config = (values: Record<string, unknown>) => ({ get: (path: string) => values[path] }) as unknown as Parameters<typeof notifierSettings>[0];
  const router = { enabled: false, routes: { info: [], warning: [], critical: [] }, sinks: [], telegram_chat_id: '', discord_channel_id: '', max_attempts: 5 };

  it('TST-1105 TST-1106 TST-1107 TST-1108 keeps Python\'s sink names and its tg-<chat> heartbeat setting (NTF-063)', () => {
    expect(notifierSettings(config({ notify_router: router }))).toMatchObject({ enabled: false, routes: { info: [], warning: [], critical: [] } });
    expect(notifierSettings(config({ notify_router: router, 'heartbeat.notify_channel': 'discord-77' }))).toMatchObject({ enabled: false, routes: { critical: [] } });
    // A router someone set up is never overridden by the old setting.
    const explicit = notifierSettings(config({ notify_router: { ...router, enabled: true, routes: { info: [], warning: [], critical: ['discord'] } }, 'heartbeat.notify_channel': 'tg-4242' }));
    expect(explicit.routes).toEqual({ info: [], warning: [], critical: ['discord'] });
    expect(explicit.sinks.find((s) => s.name === 'telegram')?.settings).toEqual({ chat_id: '' });
    const legacy = notifierSettings(config({ notify_router: router, 'heartbeat.notify_channel': 'tg-4242' }));
    expect(legacy).toMatchObject({ enabled: true, routes: { info: ['telegram'], warning: ['telegram'], critical: ['telegram'] } });
    expect(legacy.sinks.find((s) => s.name === 'telegram')).toEqual({ name: 'telegram', type: 'telegram', settings: { chat_id: '4242' } });
    const own = notifierSettings(config({ notify_router: { ...router, enabled: true, routes: { info: [], warning: [], critical: ['telegram'] }, sinks: [{ name: 'telegram', type: 'webhook', url: 'https://x' }] } }));
    expect(own.sinks.filter((s) => s.name === 'telegram')).toEqual([{ name: 'telegram', type: 'webhook', settings: { url: 'https://x' } }]);
  });
});
