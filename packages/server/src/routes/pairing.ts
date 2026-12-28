import { LIVE_CONNECTIONS } from '../live.ts';
import { z } from 'zod';
import { AUTH, AUTH_SERVICES, PairingError } from '@oneagento/auth';
import type { Device, PairingCode, PairingService } from '@oneagento/auth';
import { CONFIG } from '@oneagento/config';
import { hasScope } from '@oneagento/contracts';
import type { Principal } from '@oneagento/contracts';
import type { ServiceContainer } from '@oneagento/kernel';
import { SECURITY_EVENTS, USERS } from '@oneagento/store';
import { AUTHENTICATED, HttpProblem, notFound } from '../http.ts';
import type { RouteModule } from '../http.ts';
import { Device as DeviceSchema } from '../schemas.ts';

/** The pairing service while `pairing.enabled` is on; 503 with the fix otherwise. */
export function pairingOrFail(services: ServiceContainer): PairingService {
  const pairing = services.get(AUTH_SERVICES).pairing();
  if (!pairing) throw new HttpProblem(503, 'Service Unavailable', 'device pairing is switched off; set pairing.enabled to true', { code: 'pairing_disabled' });
  return pairing;
}

function audit(services: ServiceContainer, kind: string, detail: Record<string, unknown>, principalId?: string): void {
  services.tryGet(SECURITY_EVENTS)?.append(kind, detail, principalId).catch(() => undefined);
}

/** Mints a code. Granting admin rights, or pairing a device to another user, needs more than `pairing:manage`. */
export async function mintCode(services: ServiceContainer, principal: Principal, input: { grantAdmin: boolean; userId?: string }): Promise<PairingCode> {
  const pairing = pairingOrFail(services);
  if (input.grantAdmin && !hasScope(principal, '*')) throw new HttpProblem(403, 'Forbidden', 'only an operator with full access may pair a device with admin rights', { code: 'forbidden' });
  const userId = input.userId || undefined;
  if (userId && userId !== principal.userId && !hasScope(principal, 'auth:manage')) throw new HttpProblem(403, 'Forbidden', "pairing a device to another user needs 'auth:manage'", { code: 'forbidden' });
  if (userId) await services.get(USERS).ensure(userId);
  const code = await pairing.mint({ grantAdmin: input.grantAdmin, userId, createdBy: principal.id });
  audit(services, 'pairing.code_minted', { grantAdmin: input.grantAdmin, userId: userId ?? null }, principal.id);
  return code;
}

/** Redeems a code. Wrong codes count against the caller's address; past the limit, attempts are refused. */
export async function exchangeCode(services: ServiceContainer, clientHost: string, code: string, deviceName: string): Promise<Device & { token: string }> {
  const pairing = pairingOrFail(services);
  const limiter = services.get(AUTH).limiter;
  const now = services.get(AUTH_SERVICES).clock.now();
  const limit = services.get(CONFIG).get<number>('pairing.max_failed_per_minute');
  const key = `pairing-fail:${clientHost}`;
  if (await limiter.blocked(key, limit, now)) throw new HttpProblem(429, 'Too Many Requests', 'too many wrong pairing codes; wait a minute and try again', { code: 'rate_limited', retryAfter: 60 });
  try {
    const device = await pairing.exchange(code, deviceName);
    audit(services, 'pairing.exchanged', { deviceId: device.deviceId, deviceName: device.deviceName, isAdmin: device.isAdmin, client: clientHost });
    return device;
  } catch (err) {
    if (!(err instanceof PairingError)) throw err;
    await limiter.allow(key, Number.MAX_SAFE_INTEGER, now);
    audit(services, 'pairing.failed', { client: clientHost });
    throw new HttpProblem(400, 'Bad Request', err.message, { code: 'invalid_code' });
  }
}

export async function revokeDevice(services: ServiceContainer, principal: Principal, deviceId: string): Promise<void> {
  if (!(await pairingOrFail(services).revoke(deviceId))) throw notFound('no active device with that id');
  audit(services, 'device.revoked', { deviceId }, principal.id);
  // Its open connections end now, not at the next periodic check.
  await services.tryGet(LIVE_CONNECTIONS)?.recheck();
}

const deviceView = (d: Device) => ({ deviceId: d.deviceId, deviceName: d.deviceName, createdAt: d.createdAt, lastSeenAt: d.lastSeenAt, revokedAt: d.revokedAt, isAdmin: d.isAdmin, userId: d.userId ?? null });

export const pairingRoutes: RouteModule = (router, services) => {
  router.add({
    method: 'POST', path: '/api/v2/pairing/codes', scope: 'pairing:manage', status: 201,
    body: z.object({ grantAdmin: z.boolean().default(false), userId: z.string().max(128).optional() }),
    summary: 'A short-lived code a device exchanges for its own token', errors: [503],
    response: z.object({ code: z.string(), expiresAt: z.number().int(), grantAdmin: z.boolean(), userId: z.string().optional() }),
    handler: ({ principal, body }) => mintCode(services, principal, body),
  });
  router.add({
    method: 'POST', path: '/api/v2/pairing/exchange', public: 'a device has no credential until it exchanges its code; wrong codes are limited per address',
    body: z.object({ code: z.string().min(1).max(20), deviceName: z.string().max(100).default('') }), summary: 'Exchange a pairing code for a device token (shown once)',
    response: DeviceSchema.extend({ token: z.string() }), errors: [429, 503],
    handler: async ({ body, clientHost }) => {
      const d = await exchangeCode(services, clientHost, body.code, body.deviceName);
      return { ...deviceView(d), token: d.token };
    },
  });
  router.add({
    method: 'GET', path: '/api/v2/devices', scope: 'pairing:manage', summary: 'Paired devices', response: z.object({ devices: z.array(DeviceSchema) }), errors: [503],
    handler: async () => ({ devices: (await pairingOrFail(services).list()).map(deviceView) }),
  });
  router.add({
    method: 'DELETE', path: '/api/v2/devices/current', scope: AUTHENTICATED, summary: 'Sign out: revoke the device this request signs in with', status: 204, errors: [404, 503],
    handler: ({ principal }) => {
      const own = principal.kind === 'device' ? principal.attributes.device_id : undefined;
      if (!own) throw notFound('this request is not signed in as a paired device');
      return revokeDevice(services, principal, own);
    },
  });
  router.add({
    method: 'DELETE', path: '/api/v2/devices/:id', scope: 'pairing:manage', summary: 'Revoke a device; its token stops working at once', status: 204, errors: [404, 503],
    handler: ({ principal, params }) => revokeDevice(services, principal, params.id ?? ''),
  });
};
