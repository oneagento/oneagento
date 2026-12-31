import { createHash, createHmac, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { meta, secretRef } from '@oneagento/config';
import { describeError } from '@oneagento/kernel';
import { isLoopback, isLoopbackName } from './loopback.ts';
import type { IdentityKeys } from './identity.ts';

const MODES = ['none', 'signature', 'header', 'basic', 'oauth_client', 'identity'] as const;
const NEEDS = {
  none: [], identity: [], signature: ['secret'], header: ['name', 'value'], basic: ['client_id', 'client_secret'], oauth_client: ['token_url', 'client_id', 'client_secret'],
} as const satisfies Record<(typeof MODES)[number], readonly string[]>;
export const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;
/** Set by us or by the connection; a setting must not replace them. */
const RESERVED_HEADERS = new Set(['host', 'content-type', 'content-length', 'connection', 'transfer-encoding', 'webhook-id', 'webhook-timestamp', 'webhook-signature']);

/**
 * How this agent proves who it is to an address the operator wrote into the settings. One block for
 * every such address, so that a receiver has to be taught only once.
 */
export const OutboundAuth = z
  .strictObject({
    mode: z.enum(MODES).meta(meta({
      description: '`signature`: signs each request (Standard Webhooks). `header`: a fixed key. `basic`: an id and a secret (HTTP Basic). `oauth_client`: a short-lived token from a login server. `identity`: a token signed with this agent\'s own key, checked with its public key. `none`: only for this computer.',
    })),
    secret: secretRef('signature: the shared secret; make one with `agento auth new-secret`.'),
    previous_secret: secretRef('signature: the secret before, while the receiver changes to the new one. Requests carry both signatures.'),
    name: z.string().regex(HEADER_NAME, 'not a header name').optional().meta(meta({ description: 'header: its name, e.g. X-Api-Key.' })),
    value: secretRef('header: its value.'),
    token_url: z.string().min(1).optional().meta(meta({ description: 'oauth_client: where the login server gives out tokens.' })),
    client_id: z.string().min(1).optional().meta(meta({ description: 'basic, oauth_client: the id this agent has there.' })),
    client_secret: secretRef('basic, oauth_client: its secret.'),
    client_auth: z.enum(['basic', 'post']).default('basic').meta(meta({ description: 'oauth_client: send id and secret in the Authorization header (`basic`) or in the form (`post`).' })),
    scope: z.string().optional().meta(meta({ description: 'oauth_client: the scope to ask for.' })),
    audience: z.string().optional().meta(meta({ description: 'identity: who the token is for (default: the address called). oauth_client: sent along when the login server wants one.' })),
  })
  .superRefine((a, ctx) => {
    for (const key of NEEDS[a.mode]) if (!a[key]) ctx.addIssue({ code: 'custom', path: [key], message: `mode '${a.mode}' needs ${key}` });
    if (a.name && RESERVED_HEADERS.has(a.name.toLowerCase())) ctx.addIssue({ code: 'custom', path: ['name'], message: `the header '${a.name}' cannot be used for a key` });
  });
export type OutboundAuth = z.infer<typeof OutboundAuth>;

export type OutboundErrorCode = 'settings' | 'insecure' | 'sign_in' | 'timeout' | 'network' | 'redirect' | 'too_large';
/** Why a request to a configured address did not get an answer. The text names no secret. */
export class OutboundError extends Error {
  readonly code: OutboundErrorCode;
  /** `sign_in`: what the login server answered with. */
  readonly status?: number;
  constructor(code: OutboundErrorCode, message: string, status?: number) {
    super(message);
    this.name = 'OutboundError';
    this.code = code;
    this.status = status;
  }
}

const SECRET_PREFIX = 'whsec_';
/** A new secret for `mode: signature`, in the form of the standard. */
export const newSignatureSecret = (): string => SECRET_PREFIX + randomBytes(32).toString('base64');

/**
 * The bytes of a signature secret. Only the form of the standard is taken: the libraries on the other
 * side decode base64 whatever they are given, and a plain word would give them other bytes than us.
 */
function secretBytes(secret: string): Buffer {
  const text = secret.startsWith(SECRET_PREFIX) ? secret.slice(SECRET_PREFIX.length) : secret;
  const bytes = /^[A-Za-z0-9+/]+={0,2}$/.test(text) && text.length % 4 === 0 ? Buffer.from(text, 'base64') : Buffer.alloc(0);
  if (bytes.length < 24 || bytes.length > 64) throw new OutboundError('settings', 'the signature secret is not 24 to 64 random bytes in base64; make one with `agento auth new-secret`');
  return bytes;
}

/** The three headers of Standard Webhooks. Several secrets give several signatures; one that fits is enough. */
export function signatureHeaders(secrets: readonly string[], message: { id: string; body: string; now: number }): Record<string, string> {
  const timestamp = String(Math.floor(message.now / 1000));
  const signed = secrets.map((s) => `v1,${createHmac('sha256', secretBytes(s)).update(`${message.id}.${timestamp}.${message.body}`).digest('base64')}`);
  return { 'webhook-id': message.id, 'webhook-timestamp': timestamp, 'webhook-signature': signed.join(' ') };
}

/** Whether an address is this computer. */
export const isHere = (url: URL): boolean => isLoopbackName(url.host) || isLoopback(url.hostname);

/** What is sent out must not be readable on the way, nor the answer replaced: https, except on this computer. */
export function checkedAddress(raw: string): URL {
  const url = URL.parse(raw);
  if (!url || !/^https?:$/.test(url.protocol)) throw new OutboundError('settings', 'the address is not an http(s) address');
  if (url.username || url.password) throw new OutboundError('settings', 'the address holds a user name or password; use `auth` for that');
  if (url.protocol !== 'https:' && !isHere(url)) throw new OutboundError('insecure', `'${url.host}' is not this computer, so its address has to start with https://`);
  return url;
}

export interface OutboundRequest {
  url: string;
  /** Left out where the headers or the body prove enough by themselves. */
  auth?: OutboundAuth;
  /** The same for every try of one message, so that a repeat can be dropped. */
  id: string;
  body: string;
  contentType?: string;
  headers?: Record<string, string>;
  timeoutMs: number;
}
export interface OutboundAnswer {
  status: number;
  ok: boolean;
  text: string;
}

export interface OutboundDeps {
  interpolate(value: string): { value: string; missing: string[] };
  /** Undefined without a database: there is no key to sign with. */
  identity(): IdentityKeys | undefined;
  now(): number;
  fetch?: typeof fetch;
}

const MAX_ANSWER_BYTES = 256 * 1024;

/** RFC 6749 §2.3.1: both parts are form-encoded before they are joined. */
function basic(id: string, secret: string): string {
  const enc = (s: string) => new URLSearchParams({ s }).toString().slice(2);
  return `Basic ${Buffer.from(`${enc(id)}:${enc(secret)}`).toString('base64')}`;
}
/** A token is renewed this long before it ends. */
const RENEW_BEFORE_MS = 60_000;

/**
 * Calls addresses the operator configured, and proves who is calling. The operator chose them, so they
 * may be inside the company's network; addresses a model wrote go through the egress guard instead.
 */
export class Outbound {
  private readonly deps: OutboundDeps;
  private readonly tokens = new Map<string, { token: string; until: number }>();
  private readonly asking = new Map<string, Promise<string>>();

  constructor(deps: OutboundDeps) {
    this.deps = deps;
  }

  private secret(value: string | undefined): string {
    const r = this.deps.interpolate(value ?? '');
    if (r.missing.length) throw new OutboundError('settings', `missing secret(s): ${r.missing.join(', ')}`);
    if (!r.value) throw new OutboundError('settings', 'a secret in `auth` is empty');
    return r.value;
  }

  /** The headers that prove who is calling. `renew` drops a token that was refused. */
  async headers(auth: OutboundAuth, message: { url: URL; id: string; body: string }, renew = false): Promise<Record<string, string>> {
    switch (auth.mode) {
      case 'none':
        if (!isHere(message.url)) throw new OutboundError('insecure', `auth.mode 'none' is only for this computer; '${message.url.host}' could not tell who is calling`);
        return {};
      case 'signature':
        return signatureHeaders([this.secret(auth.secret), ...(auth.previous_secret ? [this.secret(auth.previous_secret)] : [])], { ...message, now: this.deps.now() });
      case 'header':
        return { [(auth.name as string).toLowerCase()]: this.secret(auth.value) };
      case 'basic':
        return { authorization: basic(auth.client_id as string, this.secret(auth.client_secret)) };
      case 'oauth_client':
        return { authorization: `Bearer ${await this.clientToken(auth, renew)}` };
      case 'identity': {
        const keys = this.deps.identity();
        if (!keys) throw new OutboundError('settings', "auth.mode 'identity' needs the database, which is not available");
        return { authorization: `Bearer ${await keys.mint({ audience: auth.audience ?? message.url.origin + message.url.pathname, subject: 'agent', kind: 'agent' })}` };
      }
    }
  }

  /** A token of the login server, kept until shortly before it ends. Calls at the same time ask once. */
  private clientToken(auth: OutboundAuth, renew: boolean): Promise<string> {
    const secret = this.secret(auth.client_secret);
    const key = createHash('sha256').update(JSON.stringify([auth.token_url, auth.client_id, secret, auth.client_auth, auth.scope, auth.audience])).digest('hex');
    const known = this.tokens.get(key);
    if (known && !renew && known.until > this.deps.now()) return Promise.resolve(known.token);
    let asking = this.asking.get(key);
    if (!asking) {
      asking = this.askForToken(auth, secret).then((t) => (this.tokens.set(key, t), t.token)).finally(() => this.asking.delete(key));
      this.asking.set(key, asking);
    }
    return asking;
  }

  private async askForToken(auth: OutboundAuth, secret: string): Promise<{ token: string; until: number }> {
    const id = auth.client_id as string;
    const form = new URLSearchParams({
      grant_type: 'client_credentials', ...(auth.scope ? { scope: auth.scope } : {}), ...(auth.audience ? { audience: auth.audience } : {}),
      ...(auth.client_auth === 'post' ? { client_id: id, client_secret: secret } : {}),
    });
    const proof: Record<string, string> = auth.client_auth === 'post' ? {} : { authorization: basic(id, secret) };
    const answer = await this.send(checkedAddress(this.secret(auth.token_url)), { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', ...proof }, form.toString(), 10_000);
    const json = parseObject(answer.text);
    if (!answer.ok || typeof json?.access_token !== 'string' || !json.access_token) {
      const why = typeof json?.error === 'string' ? ` (${json.error.slice(0, 100)})` : '';
      throw new OutboundError('sign_in', `the login server gave no token: HTTP ${answer.status}${why}`, answer.status);
    }
    const seconds = Number(json.expires_in);
    const lives = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 300_000;
    // One that lives shorter than the margin is still used for half its life, instead of being asked for each time.
    return { token: json.access_token, until: this.deps.now() + Math.max(lives - RENEW_BEFORE_MS, lives / 2) };
  }

  /** GETs an address. */
  async get(req: Omit<OutboundRequest, 'body' | 'contentType'>): Promise<OutboundAnswer> {
    const url = checkedAddress(req.url);
    return this.send(url, { ...req.headers, ...(req.auth ? await this.headers(req.auth, { url, id: req.id, body: '' }) : {}) }, undefined, req.timeoutMs);
  }

  /** POSTs a body and returns the answer, whatever its status. Throws `OutboundError` when there is none. */
  async post(req: OutboundRequest): Promise<OutboundAnswer> {
    const url = checkedAddress(req.url);
    const once = async (renew: boolean) =>
      this.send(url, { 'content-type': req.contentType ?? 'application/json', ...req.headers, ...(req.auth ? await this.headers(req.auth, { url, id: req.id, body: req.body }, renew) : {}) }, req.body, req.timeoutMs);
    const answer = await once(false);
    // The login server may have taken a token back before its time.
    return answer.status === 401 && req.auth?.mode === 'oauth_client' ? once(true) : answer;
  }

  private async send(url: URL, headers: Record<string, string>, body: string | undefined, timeoutMs: number): Promise<OutboundAnswer> {
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      // Not followed: a redirect would carry the proof of who we are to another place.
      const res = await (this.deps.fetch ?? fetch)(url, { method: body === undefined ? 'GET' : 'POST', headers, body, signal, redirect: 'manual' });
      if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
        await res.body?.cancel().catch(() => undefined);
        throw new OutboundError('redirect', `'${url.host}' answered with a redirect, which is not followed; use the final address`);
      }
      return { status: res.status, ok: res.ok, text: await limitedText(res, url.host) };
    } catch (err) {
      if (err instanceof OutboundError) throw err;
      if (signal.aborted) throw new OutboundError('timeout', `'${url.host}' did not answer within ${timeoutMs / 1000} s`);
      throw new OutboundError('network', `'${url.host}' could not be reached: ${describeError(err)}`);
    }
  }
}

export function parseObject(text: string): Record<string, unknown> | undefined {
  try {
    const v: unknown = JSON.parse(text);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

async function limitedText(res: Response, host: string): Promise<string> {
  if (!res.body) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    // Leaving the loop cancels the rest.
    if (size > MAX_ANSWER_BYTES) throw new OutboundError('too_large', `'${host}' answered with more than ${MAX_ANSWER_BYTES / 1024} KB`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}
