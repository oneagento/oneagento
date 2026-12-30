import { randomUUID } from 'node:crypto';
import { SignJWT, calculateJwkThumbprint, exportJWK, exportSPKI, generateKeyPair, importJWK } from 'jose';
import type { JWK } from 'jose';
import type { CredentialStore } from '@oneagento/store';

/** Where the signing key is kept in the encrypted credential store, so that several servers on one database share it. */
export const IDENTITY_KIND = 'identity_key';
const NAME = 'keys';
/** Where other systems find the public keys. */
export const JWKS_PATH = '/.well-known/jwks.json';
/** How long a token about somebody is valid: long enough for one call, too short to be worth stealing. */
export const IDENTITY_TTL_SECONDS = 300;
/** A replaced key stays published this long, for tokens and copies of the list that are still around. */
const OVERLAP_MS = 86_400_000;
/** Another process may have changed the key; it is read again after this time. */
const REREAD_MS = 30_000;
const ALG = 'ES256';
/** Claims with a meaning of their own; `extra` cannot fill one in, also when it is left out. */
const OWN_CLAIMS = new Set(['iss', 'sub', 'aud', 'exp', 'nbf', 'iat', 'jti', 'kind', 'role', 'sid', 'act']);

interface StoredKey {
  kid: string;
  /** The private key. Leaves the credential store only to sign. */
  jwk: JWK;
  createdAt: number;
  retiredAt?: number;
}
/** The first key signs; the others are only published. */
interface KeyRecord {
  keys: [StoredKey, ...StoredKey[]];
}

export interface IdentityClaims {
  /** The one system the token is for. It has to refuse a token made for another. */
  audience: string;
  subject: string;
  /** What kind of caller it is: `visitor`, `jwt`, `operator`, `system` …, or `agent` when the agent speaks for itself. */
  kind: string;
  role?: string;
  sessionId?: string;
  /** The agent that acts for the subject. */
  agent?: string;
  /** More about the subject, such as an email address, when the operator listed it. Cannot set or replace the claims above. */
  extra?: Record<string, string>;
}

export interface IdentityKeysDeps {
  store: CredentialStore;
  /** The address of this instance (`iss`). */
  issuer(): string;
  now(): number;
}

/**
 * Signs who somebody is, for systems outside: "this call is for Mara". Those systems check it with
 * the public key and any JWT library, and nothing secret has to be shared. ES256, because every
 * common library can check it.
 */
export class IdentityKeys {
  private readonly deps: IdentityKeysDeps;
  private cached?: { record: KeyRecord; at: number };
  private loading?: Promise<KeyRecord>;

  constructor(deps: IdentityKeysDeps) {
    this.deps = deps;
  }

  private async fresh(): Promise<StoredKey> {
    const { privateKey, publicKey } = await generateKeyPair(ALG, { extractable: true });
    return { kid: await calculateJwkThumbprint(await exportJWK(publicKey)), jwk: await exportJWK(privateKey), createdAt: this.deps.now() };
  }

  private async read(): Promise<KeyRecord | undefined> {
    const record = await this.deps.store.get<KeyRecord>(IDENTITY_KIND, NAME);
    if (record) this.cached = { record, at: this.deps.now() };
    return record;
  }

  private current(): KeyRecord | undefined {
    return this.cached && Math.abs(this.deps.now() - this.cached.at) < REREAD_MS ? this.cached.record : undefined;
  }

  /** The keys, made at first use. Two processes that start together end up with the same one. */
  private load(): Promise<KeyRecord> {
    const cached = this.current();
    if (cached) return Promise.resolve(cached);
    this.loading ??= (async () => {
      const stored = await this.read();
      if (stored) return stored;
      await this.deps.store.create(IDENTITY_KIND, NAME, { keys: [await this.fresh()] } satisfies KeyRecord);
      const made = await this.read();
      // It is there and cannot be read: the key the credentials are encrypted with is another one now.
      if (!made) throw new Error('the signing key cannot be read (was AGENTO_CREDENTIALS_KEY changed?); `agento auth rotate-key` makes a new one');
      return made;
    })().finally(() => (this.loading = undefined));
    return this.loading;
  }

  /** A signed statement about the subject for one system, valid for five minutes. */
  async mint(c: IdentityClaims): Promise<string> {
    const [key] = (await this.load()).keys;
    const iat = Math.floor(this.deps.now() / 1000);
    return new SignJWT({
      ...Object.fromEntries(Object.entries(c.extra ?? {}).filter(([k]) => !OWN_CLAIMS.has(k))),
      kind: c.kind, ...(c.role ? { role: c.role } : {}), ...(c.sessionId ? { sid: c.sessionId } : {}), ...(c.agent ? { act: { sub: c.agent } } : {}),
      iss: this.deps.issuer(), aud: c.audience, sub: c.subject, iat, exp: iat + IDENTITY_TTL_SECONDS, jti: randomUUID(),
    })
      .setProtectedHeader({ alg: ALG, typ: 'JWT', kid: key.kid })
      .sign(await importJWK(key.jwk, ALG));
  }

  /** The public keys as other systems read them. Asking for them never makes a key: anybody may ask. */
  async jwks(): Promise<{ keys: JWK[] }> {
    const record = this.current() ?? (await this.read());
    return { keys: (record?.keys ?? []).filter((k) => !this.expired(k)).map((k) => ({ ...publicPart(k.jwk), kid: k.kid, alg: ALG, use: 'sig' })) };
  }

  /** The key that signs now, for a system that cannot reach this one. Made if there is none yet. */
  async publicKey(): Promise<{ kid: string; pem: string; jwk: JWK }> {
    const [key] = (await this.load()).keys;
    const jwk = publicPart(key.jwk);
    return { kid: key.kid, pem: await exportSPKI((await importJWK(jwk, ALG)) as CryptoKey), jwk: { ...jwk, kid: key.kid, alg: ALG, use: 'sig' } };
  }

  /** Signs with a new key from now on; the one before stays published for a day. */
  async rotate(): Promise<{ kid: string }> {
    const now = this.deps.now();
    const before = await this.read();
    const key = await this.fresh();
    const record: KeyRecord = { keys: [key, ...(before?.keys ?? []).map((k) => ({ ...k, retiredAt: k.retiredAt ?? now })).filter((k) => !this.expired(k))] };
    await this.deps.store.put(IDENTITY_KIND, NAME, record);
    this.cached = { record, at: now };
    return { kid: key.kid };
  }

  private expired(k: StoredKey): boolean {
    return k.retiredAt !== undefined && this.deps.now() - k.retiredAt > OVERLAP_MS;
  }
}

/** Named one by one, so that nothing private can slip through. */
const publicPart = ({ kty, crv, x, y }: JWK): JWK => ({ kty, crv, x, y }) as JWK;
