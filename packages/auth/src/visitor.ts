import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const sign = (secret: string, body: string) => createHmac('sha256', secret).update(body).digest('hex');

/** Anonymous visitor tokens: `vt_<id>.<expiry unix seconds>.<signature>`. Nothing is stored. */
export function mintVisitorToken(secret: string, ttlDays: number, nowMs: number): { token: string; visitorId: string; expiresAt: number } {
  const visitorId = randomBytes(16).toString('hex');
  const expires = Math.floor(nowMs / 1000) + Math.round(ttlDays * 86_400);
  return { token: `vt_${visitorId}.${expires}.${sign(secret, `${visitorId}.${expires}`)}`, visitorId, expiresAt: expires * 1000 };
}

export function verifyVisitorToken(secret: string | undefined, token: string, nowMs: number): string | undefined {
  if (!secret || !token.startsWith('vt_')) return undefined;
  const parts = token.slice(3).split('.');
  if (parts.length !== 3) return undefined;
  const [visitorId, expires, sig] = parts as [string, string, string];
  if (!visitorId || !/^\d+$/.test(expires) || Number(expires) * 1000 < nowMs) return undefined;
  const expected = Buffer.from(sign(secret, `${visitorId}.${expires}`));
  const given = Buffer.from(sig);
  return given.length === expected.length && timingSafeEqual(given, expected) ? visitorId : undefined;
}
