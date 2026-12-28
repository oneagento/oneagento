import { createDecipheriv, createECDH, createPublicKey, hkdfSync, verify } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { FakeClock, testDsn } from '@oneagento/testkit';
import { CredentialStore, MAX_PUSH_SUBSCRIPTIONS, PushSubscriptionsRepo, migrate, openDb } from '@oneagento/store';
import type { Notification } from '@oneagento/store';
import { encryptPush, endpointProblem, pushPayload, subscriptionProblem, vapidHeader, vapidKeys, vapidPublicKey, webPushSink } from '../src/web-push.ts';

const bytes = (s: string) => Buffer.from(s, 'base64url');
const alert: Notification = { id: 'ntf_1', userId: 'ann', source: 'schedule', level: 'critical', text: 'Call Sam', handover: 'private note', status: 'unread', createdAt: 5 };

/** A browser: what it gives the page, and how it reads what arrives (RFC 8291 from the other side). */
function browser() {
  const own = createECDH('prime256v1');
  own.generateKeys();
  const auth = Buffer.alloc(16, 7);
  return {
    p256dh: own.getPublicKey('base64url'), auth: auth.toString('base64url'),
    read(message: Buffer): string {
      const salt = message.subarray(0, 16);
      const sender = message.subarray(21, 21 + (message[20] ?? 0));
      const body = message.subarray(21 + sender.length);
      const secret = Buffer.from(hkdfSync('sha256', own.computeSecret(sender), auth, Buffer.concat([Buffer.from('WebPush: info\0'), own.getPublicKey(), sender]), 32));
      const derive = (what: string, n: number) => Buffer.from(hkdfSync('sha256', secret, salt, Buffer.from(`Content-Encoding: ${what}\0`), n));
      const d = createDecipheriv('aes-128-gcm', derive('aes128gcm', 16), derive('nonce', 12));
      d.setAuthTag(body.subarray(-16));
      const plain = Buffer.concat([d.update(body.subarray(0, -16)), d.final()]);
      expect(plain.at(-1)).toBe(2);
      return plain.subarray(0, -1).toString('utf8');
    },
  };
}

describe('Web Push messages', () => {
  it('encrypts exactly as the example of RFC 8291 (appendix A)', () => {
    const out = encryptPush(
      { p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', auth: 'BTBZMqHH6r4Tts7J_aSIgg' },
      Buffer.from('When I grow up, I want to be a watermelon'),
      { privateKey: bytes('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw'), salt: bytes('DGv6ra1nlYgDCS1FRnbzlw') },
    );
    expect(out.toString('base64url')).toBe('DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN');
  });

  it('cuts a long text to what a push service takes, never inside a character', () => {
    const b = browser();
    const long = { ...alert, text: '🌊'.repeat(3000) };
    const message = encryptPush(b, pushPayload(long));
    expect(message.length).toBeLessThanOrEqual(4096);
    const { text } = JSON.parse(b.read(message)) as { text: string };
    expect(text).toMatch(/^(🌊){500,}…$/u);
  });

  it('accepts only the push services of browsers, and those the operator adds', () => {
    for (const ok of ['https://fcm.googleapis.com/fcm/send/abc', 'https://updates.push.services.mozilla.com/wpush/v2/x', 'https://wns2-by3p.notify.windows.com/w/?token=x', 'https://web.push.apple.com/Q']) expect(endpointProblem(ok)).toBeUndefined();
    for (const bad of ['http://fcm.googleapis.com/x', 'https://127.0.0.1/x', 'https://169.254.169.254/latest', 'https://fcm.googleapis.com.evil.example/x', 'https://evilfcm.googleapis.com.example', 'https://fcm.googleapis.com:8443/x', 'https://u:p@fcm.googleapis.com/x', 'nonsense']) expect(endpointProblem(bad), bad).toBeDefined();
    expect(endpointProblem('https://push.example.com/x')).toContain('notify_router.web_push.services');
    expect(endpointProblem('https://push.example.com/x', ['push.example.com'])).toBeUndefined();
    const b = browser();
    const endpoint = 'https://web.push.apple.com/Q';
    expect(subscriptionProblem({ endpoint, ...b })).toBeUndefined();
    expect(subscriptionProblem({ endpoint, ...b, auth: 'AAAA' })).toContain('keys.auth');
    expect(subscriptionProblem({ endpoint, ...b, p256dh: 'AAAA' })).toContain('keys.p256dh');
  });
});

describe('the web_push sink', () => {
  let repo: PushSubscriptionsRepo;
  let credentials: CredentialStore;
  let clock: FakeClock;
  let calls: { url: string; init: RequestInit }[];
  let status: (url: string) => number;
  let ended: Set<string>;
  const sink = () => webPushSink({
    accepted: async (id) => !ended.has(id),
    subscriptions: () => repo, keys: () => vapidKeys(credentials), clock, settings: () => ({ contact: 'mailto:me@example.com', services: [] }),
    fetch: (async (url: string, init: RequestInit) => { calls.push({ url, init }); return new Response(null, { status: status(url) }); }) as unknown as typeof fetch,
  })({});
  const subscribe = async (path: string, b = browser(), userId = 'ann') =>
    repo.save({ userId, endpoint: `https://fcm.googleapis.com/fcm/send/${path}`, p256dh: b.p256dh, auth: b.auth, vapidKey: vapidPublicKey(await vapidKeys(credentials)) });

  beforeEach(async () => {
    const db = openDb({ dsn: testDsn() });
    expect((await migrate(db)).error).toBeUndefined();
    clock = new FakeClock(Date.parse('2026-12-28T08:00:00Z'));
    repo = new PushSubscriptionsRepo(db, () => clock.now());
    credentials = new CredentialStore(db, () => 'secret', () => clock.now());
    calls = [];
    ended = new Set();
    status = () => 201;
  });

  it('sends an encrypted, signed alert to every browser of its person, and to nobody else', async () => {
    const b = browser();
    await subscribe('one', b);
    await subscribe('two');
    await subscribe('theirs', browser(), 'bob');
    expect(await sink().deliver(alert, '')).toEqual({ ok: true });
    expect(calls.map((c) => c.url.split('/').at(-1)).sort()).toEqual(['one', 'two']);
    const { init } = calls.find((c) => c.url.endsWith('one')) as { init: RequestInit };
    // Not the note the agent wrote for itself.
    expect(JSON.parse(b.read(Buffer.from(init.body as Uint8Array)))).toEqual({ id: 'ntf_1', level: 'critical', text: 'Call Sam', source: 'schedule', createdAt: 5 });
    const h = init.headers as Record<string, string>;
    expect(h).toMatchObject({ 'content-encoding': 'aes128gcm', urgency: 'high' });
    const [, head, claims, signature, k] = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(h.authorization ?? '') ?? [];
    expect(JSON.parse(bytes(claims ?? '').toString())).toEqual({ aud: 'https://fcm.googleapis.com', exp: clock.now() / 1000 + 43_200, sub: 'mailto:me@example.com' });
    const pub = bytes(k ?? '');
    const key = createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: pub.subarray(1, 33).toString('base64url'), y: pub.subarray(33).toString('base64url') }, format: 'jwk' });
    expect(verify('sha256', Buffer.from(`${head}.${claims}`), { key, dsaEncoding: 'ieee-p1363' }, bytes(signature ?? ''))).toBe(true);
  });

  it('sends nothing more to a browser whose access was taken back, and forgets it', async () => {
    const vapidKey = vapidPublicKey(await vapidKeys(credentials));
    for (const id of ['device:lost', 'device:kept']) await repo.save({ userId: 'ann', endpoint: `https://web.push.apple.com/${id.slice(7)}`, ...browser(), vapidKey, principalId: id });
    ended.add('device:lost');
    expect(await sink().deliver(alert, '')).toEqual({ ok: true });
    expect(calls.map((c) => c.url)).toEqual(['https://web.push.apple.com/kept']);
    expect((await repo.list('ann')).map((s) => s.principalId)).toEqual(['device:kept']);
  });

  it('forgets browsers that are gone, and tries again only when none got it', async () => {
    await subscribe('gone');
    await subscribe('busy');
    status = (url) => (url.endsWith('gone') ? 410 : 503);
    expect(await sink().deliver(alert, '')).toEqual({ ok: false, error: 'fcm.googleapis.com answered HTTP 503' });
    expect((await repo.list('ann')).map((s) => s.endpoint.split('/').at(-1))).toEqual(['busy']);
    await subscribe('fine');
    status = (url) => (url.endsWith('fine') ? 201 : 503);
    expect(await sink().deliver(alert, '')).toEqual({ ok: true });
    expect(await sink().deliver({ ...alert, userId: 'nobody' }, '')).toEqual({ ok: false, permanent: true, error: 'no browser is subscribed' });
  });

  it('keeps one key for all replicas, and drops subscriptions made with another', async () => {
    const [a, b] = await Promise.all([vapidKeys(credentials), vapidKeys(credentials)]);
    expect(a).toEqual(b);
    await repo.save({ userId: 'ann', endpoint: 'https://web.push.apple.com/old', ...browser(), vapidKey: 'other' });
    expect(await sink().deliver(alert, '')).toMatchObject({ ok: false, permanent: true });
    expect(calls).toHaveLength(0);
    expect(await repo.list('ann')).toEqual([]);
    expect(vapidHeader(a, 'https://web.push.apple.com/x', 'mailto:a@b', 0)).toContain(`k=${vapidPublicKey(a)}`);
  });

  it('a browser belongs to who subscribed last; the oldest of too many is dropped', async () => {
    const first = await subscribe('shared');
    expect((await subscribe('shared', browser(), 'bob')).id).toBe(first.id);
    expect(await repo.list('ann')).toEqual([]);
    expect(await repo.delete(first.id, 'ann')).toBe(false);
    for (let i = 0; i <= MAX_PUSH_SUBSCRIPTIONS; i++) {
      clock.advance(1);
      await subscribe(`n${i}`);
    }
    const left = (await repo.list('ann')).map((s) => s.endpoint.split('/').at(-1));
    expect(left).toHaveLength(MAX_PUSH_SUBSCRIPTIONS);
    expect(left).not.toContain('n0');
  });
});
