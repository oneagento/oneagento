import { createCipheriv, createECDH, createPrivateKey, generateKeyPairSync, hkdfSync, randomBytes, sign } from 'node:crypto';
import type { Clock } from '@oneagento/contracts';
import { describeError } from '@oneagento/kernel';
import type { CredentialStore, Notification, PushSubscriptionsRepo, StoredPushSubscription } from '@oneagento/store';
import type { NotifySink, SinkFactory, SinkResult } from './notifier.ts';

/**
 * Web Push: alerts for a web page that is closed. The browser gives the page an address at its maker's push
 * service and two keys; the alert is encrypted for that browser (RFC 8291), so the service cannot read it, and
 * signed with this instance's own key (VAPID, RFC 8292), so that nobody else can use the address.
 */

/** This instance's signing key, as a JWK. */
export interface VapidKeys {
  x: string;
  y: string;
  d: string;
}

const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64url');
const bytes = (s: string) => Buffer.from(s, 'base64url');

export function newVapidKeys(): VapidKeys {
  const { x, y, d } = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' });
  return { x: x as string, y: y as string, d: d as string };
}

/** What a page passes to `pushManager.subscribe` as `applicationServerKey`. */
export const vapidPublicKey = (k: VapidKeys): string => b64(Buffer.concat([Buffer.from([4]), bytes(k.x), bytes(k.y)]));

/** The key every replica uses: whoever comes first stores it. */
export async function vapidKeys(store: Pick<CredentialStore, 'get' | 'put' | 'create'>): Promise<VapidKeys> {
  const read = () => store.get<VapidKeys>('web-push', 'vapid');
  const known = await read();
  if (known) return known;
  const made = newVapidKeys();
  if (await store.create('web-push', 'vapid', made)) return made;
  const other = await read();
  if (other) return other;
  // A row that cannot be read (the secret store was replaced): browsers have to subscribe again.
  await store.put('web-push', 'vapid', made);
  return made;
}

export function vapidHeader(keys: VapidKeys, endpoint: string, contact: string, now: number): string {
  const part = (v: unknown) => b64(Buffer.from(JSON.stringify(v)));
  const data = `${part({ typ: 'JWT', alg: 'ES256' })}.${part({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: contact })}`;
  const key = createPrivateKey({ key: { kty: 'EC', crv: 'P-256', ...keys }, format: 'jwk' });
  return `vapid t=${data}.${b64(sign('sha256', Buffer.from(data), { key, dsaEncoding: 'ieee-p1363' }))}, k=${vapidPublicKey(keys)}`;
}

/** One encrypted message (`aes128gcm`, one record). `fixed` is for the test vector of RFC 8291 only. */
export function encryptPush(to: { p256dh: string; auth: string }, plain: Uint8Array, fixed?: { privateKey: Buffer; salt: Buffer }): Buffer {
  const own = createECDH('prime256v1');
  if (fixed) own.setPrivateKey(fixed.privateKey);
  else own.generateKeys();
  const pub = own.getPublicKey();
  const theirs = bytes(to.p256dh);
  const salt = fixed?.salt ?? randomBytes(16);
  const secret = Buffer.from(hkdfSync('sha256', own.computeSecret(theirs), bytes(to.auth), Buffer.concat([Buffer.from('WebPush: info\0'), theirs, pub]), 32));
  const derive = (what: string, size: number) => Buffer.from(hkdfSync('sha256', secret, salt, Buffer.from(`Content-Encoding: ${what}\0`), size));
  const cipher = createCipheriv('aes-128-gcm', derive('aes128gcm', 16), derive('nonce', 12));
  const body = Buffer.concat([cipher.update(plain), cipher.update(Buffer.from([2])), cipher.final(), cipher.getAuthTag()]);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(4096);
  return Buffer.concat([salt, size, Buffer.from([pub.length]), pub, body]);
}

/** The push services of the browsers: Chrome, Edge, Brave, Opera and Samsung; Firefox; Edge on Windows; Safari. */
const SERVICES = ['fcm.googleapis.com', 'push.services.mozilla.com', 'notify.windows.com', 'push.apple.com'];

/**
 * Why this is no address to push to, or undefined. The address comes from the caller, so only known services are
 * accepted: anything else would let a user make the agent send requests to addresses of their choice.
 */
export function endpointProblem(endpoint: string, more: readonly string[] = []): string | undefined {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return 'the endpoint is not a web address';
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return 'the endpoint must be a plain https address';
  if ([...SERVICES, ...more].some((s) => url.hostname === s || url.hostname.endsWith(`.${s}`))) return undefined;
  return `${url.hostname} is not a known push service; the operator can allow it with notify_router.web_push.services`;
}

export function subscriptionProblem(s: { endpoint: string; p256dh: string; auth: string }, more: readonly string[] = []): string | undefined {
  try {
    if (bytes(s.auth).length !== 16) return 'keys.auth must be 16 bytes, base64url';
    const own = createECDH('prime256v1');
    own.generateKeys();
    own.computeSecret(bytes(s.p256dh));
  } catch {
    return 'keys.p256dh is not a public P-256 key, base64url';
  }
  return endpointProblem(s.endpoint, more);
}

/** What the page's service worker gets. Push services take 4096 bytes in all, so long texts are cut. */
export function pushPayload(n: Notification): Buffer {
  const make = (text: string) => Buffer.from(JSON.stringify({ id: n.id, level: n.level, text, source: n.source, createdAt: n.createdAt, ...(n.originSessionId ? { originSessionId: n.originSessionId } : {}) }));
  const chars = Array.from(n.text);
  let keep = chars.length;
  let out = make(n.text);
  while (out.length > 3500 && keep > 0) {
    keep = Math.floor(keep * 0.8);
    out = make(`${chars.slice(0, keep).join('')}…`);
  }
  return out;
}

export interface WebPushDeps {
  subscriptions(): PushSubscriptionsRepo;
  keys(): Promise<VapidKeys>;
  settings(): { contact: string; services: string[] };
  /** Whether the access a browser subscribed with still stands. */
  accepted(principalId: string): Promise<boolean>;
  clock: Clock;
  fetch?: typeof fetch;
}

/** Sends an alert to one browser: `sent`, `gone` (it unsubscribed, or may not have alerts any more), or what went wrong. */
export function pushSender(deps: Omit<WebPushDeps, 'subscriptions'>): (s: StoredPushSubscription, alert: Notification) => Promise<'sent' | 'gone' | string> {
  return async (s, alert) => {
    const keys = await deps.keys();
    const { contact, services } = deps.settings();
    const wrong = endpointProblem(s.endpoint, services);
    if (wrong) return wrong;
    // Made with a key that is no longer ours: the service would refuse it for ever.
    if (s.vapidKey !== vapidPublicKey(keys)) return 'gone';
    try {
      // Signed out, or its key revoked: whoever has that computer now must not read on.
      if (s.principalId && !(await deps.accepted(s.principalId))) return 'gone';
      const res = await (deps.fetch ?? fetch)(s.endpoint, {
        method: 'POST', body: new Uint8Array(encryptPush(s, pushPayload(alert))), redirect: 'error', signal: AbortSignal.timeout(10_000),
        headers: {
          authorization: vapidHeader(keys, s.endpoint, contact, deps.clock.now()), 'content-encoding': 'aes128gcm', 'content-type': 'application/octet-stream',
          ttl: '86400', urgency: alert.level === 'critical' ? 'high' : 'normal',
        },
      });
      await res.body?.cancel();
      if (res.status === 404 || res.status === 410) return 'gone';
      return res.ok ? 'sent' : `${new URL(s.endpoint).hostname} answered HTTP ${res.status}`;
    } catch (err) {
      return describeError(err);
    }
  };
}

/** Sends an alert to every browser its person subscribed. */
export function webPushSink(deps: WebPushDeps): SinkFactory {
  const send = pushSender(deps);
  return (): NotifySink => ({
    async deliver(alert): Promise<SinkResult> {
      const repo = deps.subscriptions();
      const list = await repo.list(alert.userId);
      const results = await Promise.all(list.map((s) => send(s, alert)));
      await Promise.all(list.filter((_, i) => results[i] === 'gone').map((s) => repo.delete(s.id, s.userId)));
      // One browser that got it is enough: trying again would show it there twice.
      if (results.includes('sent')) return { ok: true };
      const errors = results.filter((r) => r !== 'gone');
      return errors.length ? { ok: false, error: errors.join('; ') } : { ok: false, permanent: true, error: 'no browser is subscribed' };
    },
  });
}
