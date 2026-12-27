import { createHash } from 'node:crypto';
import type { ConfigService } from '@oneagento/config';
import { MemoryRateLimiter, describeError } from '@oneagento/kernel';
import type { Logger, RateLimiter } from '@oneagento/kernel';
import { MAX_SKEW_SECONDS, verifySignature } from '@oneagento/network';
import type { AgentIdentity } from '@oneagento/network';
import { EgressGuard } from '@oneagento/tools-core';
import { CARD_PATH } from './card.ts';
import type { A2aClient, A2aClientStore, A2aCredential } from './clients.ts';
import { baseUrl, serverSettings } from './config.ts';
import type { A2aClaims, TokenSigner } from './tokens.ts';
import { TOKEN_TTL_SECONDS } from './tokens.ts';

export const OAUTH_PATHS = {
  discovery: '/oauth/.well-known/openid-configuration',
  jwks: '/oauth/jwks.json',
  register: '/oauth/register',
  token: '/oauth/token',
  accept: '/api/v1/a2a/connections/accept',
} as const;

/** Registrations one address may make per hour, and pending requests kept at most (SEC-V23). */
export const REGISTRATIONS_PER_HOUR = 10;
export const MAX_PENDING = 50;
/** How long an outbound request to another agent may take (NET-216). */
const PEER_TIMEOUT_MS = 10_000;

/** An OAuth-style failure: `{error, error_description}` with an HTTP status (RFC 6749 §5.2). */
export class OAuthError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, description?: string) {
    super(description ?? code);
    this.status = status;
    this.code = code;
  }
  toJSON(): { error: string; error_description?: string } {
    return this.message === this.code ? { error: this.code } : { error: this.code, error_description: this.message };
  }
}

/** A connection attempt to another agent failed; the message says why, for the operator. */
export class A2aConnectError extends Error {}

const trim = (url: string): string => url.replace(/\/+$/, '');
const unpad = (key: string): string => key.trim().replace(/=+$/, '');

/** An agent's base address from its card, `/a2a` or API URL (NET-216, NET-217, NET-218). */
export function baseOf(url: string): string {
  return trim(url.trim().replace(/(\/\.well-known.*|\/api\/.*|\/a2a(\/.*)?)$/, ''));
}

/** What a registering agent signs (NET-211). */
export const registerMessage = (cardUrl: string, signedAt: number): string => `a2a-register/${trim(cardUrl)}/${signedAt}`;
/** What an approving agent signs: the receiver's base, which is what a Python receiver checks (SEC-V13). */
export const acceptMessage = (base: string, signedAt: number): string => `a2a-accept/${trim(base)}/${signedAt}`;
/**
 * Bound forms, sent next to Python's in `bound_signature` (spec 14 D4, D2). Python's register
 * message does not name the receiver, so it can be replayed to another agent for five minutes,
 * and its accept message does not name the client id or the secret. These do; Python ignores
 * the extra field. A receiver checks it when present, and requires it with
 * `a2a.server.require_bound_signatures`.
 */
export const registerBoundMessage = (cardUrl: string, receiverBase: string, signedAt: number): string => `a2a-register-v2/${trim(cardUrl)}/${trim(receiverBase)}/${signedAt}`;
export const acceptBoundMessage = (receiverBase: string, clientId: string, secret: string, signedAt: number): string =>
  `a2a-accept-v2/${trim(receiverBase)}/${clientId}/${createHash('sha256').update(secret).digest('hex')}/${signedAt}`;

export interface RegisterBody {
  client_name?: unknown;
  agent_card_url?: unknown;
  agent_pubkey?: unknown;
  signature?: unknown;
  signed_at?: unknown;
  bound_signature?: unknown;
}

export interface AcceptBody {
  client_id?: unknown;
  client_secret?: unknown;
  caller_card_url?: unknown;
  caller_pubkey?: unknown;
  signature?: unknown;
  signed_at?: unknown;
  bound_signature?: unknown;
}

export interface ApproveResult {
  client: A2aClient;
  /** The callback reached the other agent with its secret. */
  delivered: boolean;
  /** Present when not delivered: the operator passes it on. */
  secret?: string;
  tokenEndpoint?: string;
  /** Why the secret was not delivered. */
  note?: string;
  /** We registered with the other agent in turn (auto_connect_back), in the background. */
  connectingBack: boolean;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
function seconds(v: unknown): number | undefined {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : Number.NaN;
  return Number.isFinite(n) ? Math.trunc(n) : undefined;
}
const isHttpUrl = (v: string): boolean => {
  try {
    const u = new URL(v);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
};

export interface A2aOAuthDeps {
  config: ConfigService;
  identity: () => AgentIdentity;
  store: A2aClientStore;
  signer: () => TokenSigner;
  logger: Logger;
  now?: () => number;
  /** Counts registrations per address; the shared one when replicas share a limiter. */
  limiter?: RateLimiter;
  /** Posture errors for surface `a2a` not accepted in security.accept_risks: the shared check (`postureBlocking`). */
  blocking: () => readonly { code: string }[];
}

/**
 * The A2A authorization server and connection protocol (NET-208…NET-218, ADR 0018 §7), with
 * the port's fixes: secrets are sent only to an address that publishes the key the agent
 * registered with, every outbound request passes the egress guard, and an accept callback is
 * taken only for an agent we registered with, signed by the key that agent publishes.
 */
export class A2aOAuth {
  private readonly d: A2aOAuthDeps;
  private readonly registrations: RateLimiter;
  private readonly now: () => number;
  /** Background connect-backs, so tests and shutdown can wait for them. */
  readonly background = new Set<Promise<unknown>>();

  constructor(deps: A2aOAuthDeps) {
    this.d = deps;
    this.now = deps.now ?? Date.now;
    this.registrations = deps.limiter ?? new MemoryRateLimiter();
  }

  get base(): string {
    return baseUrl(this.d.config);
  }

  private guard(): EgressGuard {
    const allow = this.d.config.get<string[] | undefined>('egress.allow_hosts');
    return new EgressGuard({ allowHosts: Array.isArray(allow) ? allow : [] });
  }

  discovery(): Record<string, unknown> {
    const base = this.base;
    return {
      issuer: base,
      jwks_uri: `${base}${OAUTH_PATHS.jwks}`,
      token_endpoint: `${base}${OAUTH_PATHS.token}`,
      registration_endpoint: `${base}${OAUTH_PATHS.register}`,
      token_endpoint_auth_methods_supported: ['client_secret_basic'],
      grant_types_supported: ['client_credentials'],
      // SEC-V16: no implicit `token` response type; client credentials have none.
      response_types_supported: [],
    };
  }

  /** The agent identity key, which peers check our signatures with (NET-209). */
  jwks(): { keys: unknown[] } {
    try {
      return { keys: [this.d.identity().jwk()] };
    } catch (err) {
      this.d.logger.warn('a2a: agent identity key unavailable', { error: describeError(err) });
      return { keys: [] };
    }
  }

  /** NET-210/211: a pending client (202), or approved at once with `auto_approve` (201). */
  async register(body: RegisterBody, address: string): Promise<{ status: 201 | 202; body: Record<string, unknown> }> {
    const name = str(body.client_name);
    if (!name) throw new OAuthError(400, 'invalid_client_metadata', 'client_name required');
    if (name.length > 200) throw new OAuthError(400, 'invalid_client_metadata', 'client_name is too long');
    const cardUrl = str(body.agent_card_url);
    if (cardUrl && (cardUrl.length > 2048 || !isHttpUrl(cardUrl))) throw new OAuthError(400, 'invalid_client_metadata', 'agent_card_url must be an http(s) URL');

    let pubkey = str(body.agent_pubkey);
    const signature = str(body.signature);
    const signedAt = seconds(body.signed_at);
    if (pubkey && signature && signedAt !== undefined) {
      if (Math.abs(this.now() / 1000 - signedAt) > MAX_SKEW_SECONDS) throw new OAuthError(400, 'invalid_client_metadata', 'signature timestamp too far from now');
      // Python's connect-back reuses its accept signature, `a2a-accept/<its own base>/t`
      // (NET-217 §9). It proves the same thing: the sender holds the key for that address.
      const valid = verifySignature(pubkey, registerMessage(cardUrl ?? '', signedAt), signature) || (cardUrl !== undefined && verifySignature(pubkey, acceptMessage(baseOf(cardUrl), signedAt), signature));
      if (!valid) throw new OAuthError(400, 'invalid_client_metadata', 'bad signature');
      // spec 14 D4: the bound signature names this agent, so a registration meant for another one is refused.
      const bound = str(body.bound_signature);
      if (bound ? !verifySignature(pubkey, registerBoundMessage(cardUrl ?? '', this.base, signedAt), bound) : serverSettings(this.d.config).require_bound_signatures) {
        throw new OAuthError(400, 'invalid_client_metadata', bound ? 'the registration was signed for another agent' : 'a bound signature is required (a2a.server.require_bound_signatures)');
      }
    } else {
      // Unsigned (an agent other than OneAgento): a key it did not prove it holds is not kept.
      pubkey = undefined;
    }

    if (!(await this.registrations.allow(`dcr:${address}`, REGISTRATIONS_PER_HOUR, this.now(), 3_600_000))) throw new OAuthError(429, 'slow_down', 'too many registrations from this address; try again later');
    if ((await this.d.store.countPending()) >= MAX_PENDING) throw new OAuthError(429, 'slow_down', 'too many connection requests are waiting for the operator; try again later');

    const clientId = await this.d.store.register({ name, agentCardUrl: cardUrl ?? null, agentPubkey: pubkey ?? null });
    // auto_approve removes the human gate, so it is a posture error: honoured only once the
    // operator has accepted that risk by name (spec 12 SEC-V03).
    if (serverSettings(this.d.config).auto_approve && !this.d.blocking().some((f) => f.code === 'a2a_auto_approve')) {
      const approved = await this.d.store.approve(clientId);
      if (approved) {
        this.d.logger.info('a2a: connection approved automatically', { clientId, name });
        return { status: 201, body: { client_id: clientId, client_secret: approved.secret, status: 'approved', token_endpoint: `${this.base}${OAUTH_PATHS.token}` } };
      }
    }
    this.d.logger.info('a2a: connection request waiting for approval', { clientId, name, address });
    return { status: 202, body: { client_id: clientId, status: 'pending', message: 'Connection request pending operator approval.' } };
  }

  /** NET-212: client credentials (HTTP Basic) for a one-hour token. */
  async token(authorization: string | undefined, grantType: string | undefined): Promise<{ access_token: string; token_type: 'bearer'; expires_in: number; scope: string }> {
    const creds = parseBasic(authorization);
    if (!creds) throw new OAuthError(401, 'invalid_client');
    const client = await this.d.store.verify(creds.id, creds.secret);
    if (!client) throw new OAuthError(401, 'invalid_client');
    if ((grantType ?? 'client_credentials') !== 'client_credentials') throw new OAuthError(400, 'unsupported_grant_type');
    let signer: TokenSigner;
    try {
      signer = this.d.signer();
    } catch (err) {
      this.d.logger.error('a2a: token key unavailable', { error: describeError(err) });
      throw new OAuthError(503, 'server_error');
    }
    const { token } = signer.mint({ clientId: client.clientId, role: serverSettings(this.d.config).role, base: this.base, now: this.now() });
    return { access_token: token, token_type: 'bearer', expires_in: TOKEN_TTL_SECONDS, scope: 'chat' };
  }

  /** The approved client a token belongs to; revocation takes effect at once (SEC-V16). */
  async clientOf(token: string): Promise<{ client: A2aClient; claims: A2aClaims } | undefined> {
    let claims: A2aClaims | undefined;
    try {
      claims = this.d.signer().check(token, this.base, this.now());
    } catch {
      return undefined;
    }
    if (!claims) return undefined;
    const client = await this.d.store.get(claims.sub);
    return client?.status === 'approved' ? { client, claims } : undefined;
  }

  /** The Ed25519 keys another agent publishes at `/oauth/jwks.json`. */
  async peerKeys(base: string): Promise<string[]> {
    const res = await this.guard().fetch(`${trim(base)}${OAUTH_PATHS.jwks}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(PEER_TIMEOUT_MS) });
    if (res.status !== 200) {
      await res.body?.cancel();
      throw new A2aConnectError(`${base}${OAUTH_PATHS.jwks} answered ${res.status}`);
    }
    const doc = (await res.json().catch(() => undefined)) as { keys?: unknown } | undefined;
    const keys = Array.isArray(doc?.keys) ? doc.keys : [];
    return keys
      .filter((k): k is { kty: string; crv: string; x: string } => Boolean(k) && typeof k === 'object' && (k as { kty?: unknown }).kty === 'OKP' && (k as { crv?: unknown }).crv === 'Ed25519' && typeof (k as { x?: unknown }).x === 'string')
      .map((k) => unpad(k.x));
  }

  /**
   * NET-216 with the SEC-V14/V15 fixes: the secret is sent only to the address the agent
   * registered with, and only when that address publishes the key the registration was signed
   * with. Otherwise the operator gets the secret to pass on.
   */
  async approve(clientId: string): Promise<ApproveResult | undefined> {
    const approved = await this.d.store.approve(clientId);
    if (!approved) return undefined;
    const { client, secret } = approved;
    const base = this.base;
    this.d.logger.info('a2a: connection approved', { clientId, name: client.name });
    const handBack = (note: string): ApproveResult => ({ client, delivered: false, secret, tokenEndpoint: `${base}${OAUTH_PATHS.token}`, note, connectingBack: false });

    if (!client.agentCardUrl || !client.agentPubkey) return handBack('the agent did not register as a signed OneAgento agent; pass the secret on to it yourself');
    const callerBase = baseOf(client.agentCardUrl);
    let identity: AgentIdentity;
    try {
      identity = this.d.identity();
    } catch (err) {
      return handBack(`this agent's identity key is unavailable (${describeError(err)}); pass the secret on yourself`);
    }
    try {
      const keys = await this.peerKeys(callerBase);
      if (!keys.includes(unpad(client.agentPubkey))) return handBack(`${callerBase} does not publish the key the request was signed with, so the secret was not sent there; pass it on yourself if you trust the agent`);
    } catch (err) {
      return handBack(`could not read ${callerBase}${OAUTH_PATHS.jwks} (${describeError(err)}); pass the secret on yourself`);
    }

    const signedAt = Math.floor(this.now() / 1000);
    const body = {
      client_id: client.clientId,
      client_secret: secret,
      caller_card_url: `${base}${CARD_PATH}`,
      caller_pubkey: identity.pubkey,
      signature: identity.sign(acceptMessage(callerBase, signedAt)),
      signed_at: signedAt,
      bound_signature: identity.sign(acceptBoundMessage(callerBase, client.clientId, secret, signedAt)),
    };
    try {
      const res = await this.guard().fetch(`${callerBase}${OAUTH_PATHS.accept}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(PEER_TIMEOUT_MS),
      });
      await res.body?.cancel();
      if (res.status >= 300) return handBack(`${callerBase} refused the credentials (HTTP ${res.status}); pass the secret on yourself`);
    } catch (err) {
      return handBack(`could not reach ${callerBase} (${describeError(err)}); pass the secret on yourself`);
    }

    let connectingBack = false;
    if (serverSettings(this.d.config).auto_connect_back) {
      const existing = await this.d.store.getCredential(callerBase);
      if (!existing) {
        connectingBack = true;
        const job = this.connect(callerBase)
          .then((c) => this.d.logger.info('a2a: registered with the approved agent in turn', { target: c.targetUrl, status: c.status }))
          .catch((err: unknown) => this.d.logger.warn('a2a: could not register with the approved agent in turn', { target: callerBase, error: describeError(err) }));
        this.background.add(job);
        void job.finally(() => this.background.delete(job));
      }
    }
    return { client, delivered: true, connectingBack };
  }

  /**
   * Registers this agent with another one (NET-217 and the client tools): a signed request,
   * kept as a pending credential until that agent approves and calls us back.
   */
  async connect(url: string): Promise<A2aCredential> {
    const target = baseOf(url);
    if (!isHttpUrl(target)) throw new A2aConnectError(`'${url}' is not an http(s) address`);
    const guard = this.guard();
    // Signed only when our own A2A server is on: the other agent checks the signature against
    // our card and JWKS, which answer 404 otherwise (NET-306).
    const signed = serverSettings(this.d.config).enabled;
    const identity = signed ? this.d.identity() : undefined;
    const card = await guard.fetch(`${target}${CARD_PATH}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(PEER_TIMEOUT_MS) });
    await card.body?.cancel();
    if (card.status !== 200) throw new A2aConnectError(`${target}${CARD_PATH} answered ${card.status}: is it an A2A agent with A2A switched on?`);

    const ourCard = `${this.base}${CARD_PATH}`;
    const signedAt = Math.floor(this.now() / 1000);
    const res = await guard.fetch(`${target}${OAUTH_PATHS.register}`, {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, signal: AbortSignal.timeout(PEER_TIMEOUT_MS),
      body: JSON.stringify({
        client_name: serverSettings(this.d.config).name,
        ...(identity
          ? { agent_card_url: ourCard, agent_pubkey: identity.pubkey, signature: identity.sign(registerMessage(ourCard, signedAt)), signed_at: signedAt, bound_signature: identity.sign(registerBoundMessage(ourCard, target, signedAt)) }
          : {}),
      }),
    });
    const answer = (await res.json().catch(() => undefined)) as { client_id?: unknown; client_secret?: unknown; error?: unknown; error_description?: unknown } | undefined;
    if (![200, 201, 202].includes(res.status) || typeof answer?.client_id !== 'string' || !answer.client_id) {
      const why = typeof answer?.error_description === 'string' ? answer.error_description : typeof answer?.error === 'string' ? answer.error : `HTTP ${res.status}`;
      throw new A2aConnectError(`${target} refused the registration: ${why}`);
    }
    const secret = typeof answer.client_secret === 'string' ? answer.client_secret : '';
    const credential = { targetUrl: target, clientId: answer.client_id, clientSecret: secret, status: secret ? ('approved' as const) : ('pending' as const) };
    await this.d.store.putCredential(credential);
    this.d.logger.info('a2a: registered with another agent', { target, clientId: credential.clientId, status: credential.status });
    return { ...credential, createdAt: this.now() };
  }

  /**
   * NET-218 with the SEC-V12/V13 fixes: credentials are taken only for an agent we registered
   * with (same client id), and only with a signature by a key that agent publishes. Both
   * message forms verify: ours (receiver base) and Python's (approver base).
   */
  async accept(body: AcceptBody): Promise<{ status: 'ok' }> {
    const clientId = str(body.client_id);
    const secret = str(body.client_secret);
    const cardUrl = str(body.caller_card_url);
    const signature = str(body.signature);
    const signedAt = seconds(body.signed_at);
    if (!clientId || !secret || !cardUrl) throw new OAuthError(400, 'invalid_request', 'client_id, client_secret and caller_card_url are required');
    if (!signature || signedAt === undefined) throw new OAuthError(400, 'invalid_signature', 'the callback must be signed');
    const target = baseOf(cardUrl);
    const pending = await this.d.store.getCredential(target);
    if (pending?.clientId !== clientId) throw new OAuthError(403, 'unknown_registration', 'this agent has no registration with that client id there');
    if (Math.abs(this.now() / 1000 - signedAt) > MAX_SKEW_SECONDS) throw new OAuthError(400, 'signature_expired');

    let keys: string[];
    try {
      keys = await this.peerKeys(target);
    } catch (err) {
      this.d.logger.warn('a2a: could not read the approving agent\'s keys', { target, error: describeError(err) });
      throw new OAuthError(400, 'invalid_signature', `could not read ${target}${OAUTH_PATHS.jwks}`);
    }
    const messages = [acceptMessage(this.base, signedAt), acceptMessage(target, signedAt)];
    if (!keys.some((k) => messages.some((m) => verifySignature(k, m, signature)))) throw new OAuthError(400, 'invalid_signature');
    // spec 14 D2: the bound signature covers the client id and the secret, so neither can be swapped in transit.
    const bound = str(body.bound_signature);
    if (bound ? !keys.some((k) => verifySignature(k, acceptBoundMessage(this.base, clientId, secret, signedAt), bound)) : serverSettings(this.d.config).require_bound_signatures) {
      throw new OAuthError(400, 'invalid_signature', bound ? 'the bound signature does not match these credentials' : 'a bound signature is required (a2a.server.require_bound_signatures)');
    }

    await this.d.store.putCredential({ targetUrl: target, clientId, clientSecret: secret, status: 'approved' });
    this.d.logger.info('a2a: received credentials for calling another agent', { target, clientId });
    return { status: 'ok' };
  }
}

/** `Authorization: Basic base64(id:secret)`; undefined when absent or malformed. */
export function parseBasic(authorization: string | undefined): { id: string; secret: string } | undefined {
  if (!authorization || !/^basic /i.test(authorization)) return undefined;
  let decoded: string;
  try {
    decoded = Buffer.from(authorization.slice(6).trim(), 'base64').toString('utf8');
  } catch {
    return undefined;
  }
  const at = decoded.indexOf(':');
  if (at <= 0) return undefined;
  const id = decoded.slice(0, at);
  const secret = decoded.slice(at + 1);
  return id && secret ? { id, secret } : undefined;
}
