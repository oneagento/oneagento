import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import type { Db } from '@oneagento/store';

/** No 0/O, 1/I/L: codes are read aloud and typed on phones. */
const ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';

export interface PairingSettings {
  codeTtlSeconds: number;
  /** 0 = device tokens do not expire. */
  deviceTokenTtlDays: number;
}

export interface PairingCode {
  code: string;
  expiresAt: number;
  grantAdmin: boolean;
  userId?: string;
}

export interface Device {
  deviceId: string;
  deviceName: string;
  createdAt: number;
  lastSeenAt: number | null;
  revokedAt: number | null;
  isAdmin: boolean;
  userId?: string;
}

export class PairingError extends Error {
  constructor(message = 'Pairing code is invalid, already used, or expired.') {
    super(message);
    this.name = 'PairingError';
  }
}

export function newPairingCode(): string {
  const pick = () => ALPHABET[randomInt(ALPHABET.length)] as string;
  return `${Array.from({ length: 4 }, pick).join('')}-${Array.from({ length: 4 }, pick).join('')}`;
}

/** A code as a person typed it: small letters, spaces, or without the dash. */
function readCode(typed: string): string {
  const plain = typed.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return `${plain.slice(0, 4)}-${plain.slice(4)}`;
}

/**
 * Device pairing: an operator mints a short-lived code; a device exchanges it once for its own
 * token (`dvt_<id>.<secret>`). Only an HMAC of the secret is stored, keyed by a signing
 * secret, so a copy of the database cannot be turned into working tokens.
 */
export class PairingService {
  private readonly db: Db;
  private readonly now: () => number;
  private readonly signingSecret: () => string | undefined;
  private readonly settings: () => PairingSettings;

  constructor(deps: { db: Db; now: () => number; signingSecret: () => string | undefined; settings: () => PairingSettings }) {
    this.db = deps.db;
    this.now = deps.now;
    this.signingSecret = deps.signingSecret;
    this.settings = deps.settings;
  }

  private hash(deviceId: string, secret: string): string {
    const key = this.signingSecret();
    if (!key) throw new Error('pairing has no signing secret');
    return createHmac('sha256', key).update(`${deviceId}.${secret}`).digest('hex');
  }

  async mint(input: { grantAdmin?: boolean; userId?: string; createdBy?: string } = {}): Promise<PairingCode> {
    const now = this.now();
    await this.db.deleteFrom('pairing_codes').where('expires_at', '<', now).where('consumed_at', 'is', null).execute();
    const code = newPairingCode();
    const expiresAt = now + this.settings().codeTtlSeconds * 1000;
    await this.db
      .insertInto('pairing_codes')
      .values({ code, created_at: now, expires_at: expiresAt, consumed_at: null, grant_admin: input.grantAdmin ? 1 : 0, user_id: input.userId ?? null, created_by: input.createdBy ?? null })
      .execute();
    return { code, expiresAt, grantAdmin: Boolean(input.grantAdmin), ...(input.userId ? { userId: input.userId } : {}) };
  }

  /** Redeems a code once. The token is returned here and never again. */
  async exchange(rawCode: string, deviceName = ''): Promise<Device & { token: string }> {
    const code = readCode(rawCode);
    const now = this.now();
    // Single use even under concurrent attempts: only the request whose update changes the row wins.
    const consumed = await this.db
      .updateTable('pairing_codes')
      .set({ consumed_at: now })
      .where('code', '=', code)
      .where('consumed_at', 'is', null)
      .where('expires_at', '>=', now)
      .executeTakeFirst();
    if (Number(consumed.numUpdatedRows) !== 1) throw new PairingError();
    const row = await this.db.selectFrom('pairing_codes').selectAll().where('code', '=', code).executeTakeFirstOrThrow();
    const deviceId = randomBytes(16).toString('hex');
    const secret = randomBytes(24).toString('hex');
    const device: Device = {
      deviceId, deviceName: deviceName.trim().slice(0, 100) || 'Unnamed device', createdAt: now, lastSeenAt: null, revokedAt: null,
      isAdmin: row.grant_admin === 1, ...(row.user_id ? { userId: row.user_id } : {}),
    };
    await this.db
      .insertInto('devices')
      .values({
        device_id: deviceId, device_name: device.deviceName, token_hash: this.hash(deviceId, secret), created_at: now, last_seen_at: null, revoked_at: null,
        paired_from_code: code, is_admin: device.isAdmin ? 1 : 0, user_id: row.user_id,
      })
      .execute();
    return { ...device, token: `dvt_${deviceId}.${secret}` };
  }

  /** The device a token belongs to, if the token is valid now. Says nothing about why it is not. */
  async verify(token: string): Promise<Device | undefined> {
    if (!token.startsWith('dvt_')) return undefined;
    const dot = token.indexOf('.');
    const deviceId = dot > 4 ? token.slice(4, dot) : '';
    const secret = dot > 4 ? token.slice(dot + 1) : '';
    if (!deviceId || !secret || !this.signingSecret()) return undefined;
    const row = await this.db.selectFrom('devices').selectAll().where('device_id', '=', deviceId).executeTakeFirst();
    if (!row || row.revoked_at !== null) return undefined;
    const given = Buffer.from(this.hash(deviceId, secret), 'hex');
    const stored = Buffer.from(row.token_hash, 'hex');
    if (given.length !== stored.length || !timingSafeEqual(given, stored)) return undefined;
    if (this.expired(row.created_at)) return undefined;
    const now = this.now();
    await this.db.updateTable('devices').set({ last_seen_at: now }).where('device_id', '=', deviceId).execute();
    return toDevice({ ...row, last_seen_at: now });
  }

  /** Whether the device's token would be accepted now. */
  async active(deviceId: string): Promise<boolean> {
    const row = await this.db.selectFrom('devices').select(['revoked_at', 'created_at']).where('device_id', '=', deviceId).executeTakeFirst();
    return row !== undefined && row.revoked_at === null && !this.expired(row.created_at);
  }

  private expired(createdAt: number): boolean {
    const ttlDays = this.settings().deviceTokenTtlDays;
    return ttlDays > 0 && this.now() > createdAt + ttlDays * 86_400_000;
  }

  async list(): Promise<Device[]> {
    return (await this.db.selectFrom('devices').selectAll().orderBy('created_at', 'desc').execute()).map(toDevice);
  }

  /** True when an active device was revoked. */
  async revoke(deviceId: string): Promise<boolean> {
    const r = await this.db.updateTable('devices').set({ revoked_at: this.now() }).where('device_id', '=', deviceId).where('revoked_at', 'is', null).executeTakeFirst();
    return Number(r.numUpdatedRows) > 0;
  }
}

function toDevice(r: { device_id: string; device_name: string; created_at: number; last_seen_at: number | null; revoked_at: number | null; is_admin: number; user_id: string | null }): Device {
  return {
    deviceId: r.device_id, deviceName: r.device_name, createdAt: r.created_at, lastSeenAt: r.last_seen_at, revokedAt: r.revoked_at, isAdmin: r.is_admin === 1,
    ...(r.user_id ? { userId: r.user_id } : {}),
  };
}
