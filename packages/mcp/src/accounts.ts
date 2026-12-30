import { createHash, randomUUID } from 'node:crypto';
import { discoverAuthorizationServerMetadata, discoverOAuthProtectedResourceMetadata, discoverOAuthServerInfo, exchangeAuthorization, refreshAuthorization, registerClient, startAuthorization } from '@modelcontextprotocol/sdk/client/auth.js';
import type { OAuthDiscoveryState } from '@modelcontextprotocol/sdk/client/auth.js';
import { InvalidGrantError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { AuthorizationServerMetadata, OAuthClientInformationMixed, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { checkResourceAllowed, resourceUrlFromServerUrl } from '@modelcontextprotocol/sdk/shared/auth-utils.js';
import { checkedAddress, isHere } from '@oneagento/auth';
import type { Clock, Principal } from '@oneagento/contracts';
import { mayUseOwnAccounts } from '@oneagento/engine';
import { describeError } from '@oneagento/kernel';
import type { Logger } from '@oneagento/kernel';
import type { ConnectionStore, CredentialStore, OneTimeStore, StoredConnection } from '@oneagento/store';
import { perUser, titleOf } from './config.ts';
import type { McpClientConfig } from './config.ts';

const ATTEMPT = 'connect_attempt';
const CODE = 'connect_code';
/** Clients this agent registered at login servers, for people's own accounts. */
const CLIENT_KIND = 'mcp_person_client';
const ATTEMPT_MS = 10 * 60_000;
const CODE_MS = 2 * 60_000;
const TIMEOUT_MS = 15_000;
/** A key that ends sooner than this is renewed before it is used. */
const RENEW_BEFORE_MS = 60_000;
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const GOOGLE = 'https://accounts.google.com';
const s256 = (v: string) => createHash('sha256').update(v).digest('base64url');

/** Where people sign in for a server. */
interface LoginServer {
  address: string;
  metadata?: AuthorizationServerMetadata;
  /** The name of the MCP server there, so that the key is good for it only. */
  resource?: string;
  scope?: string;
}

/** What is kept (encrypted) for one person and one server. */
interface Account {
  /** New with each sign-in, so nothing that belongs to an earlier one is used again. */
  id: string;
  /** The server it was made for. A key never goes to another address, whatever the settings say later. */
  url: string;
  tokens: OAuthTokens;
  expiresAt?: number;
  login: LoginServer;
  /** Only a client this agent registered itself; others are read from the settings. */
  client?: OAuthClientInformationMixed;
}

interface Attempt {
  service: string;
  userId: string;
  url: string;
  verifier: string;
  redirectUri: string;
  login: LoginServer;
  client?: OAuthClientInformationMixed;
  /** Hash of the secret the page keeps; the code is worthless without it. */
  pageChallenge: string;
  returnTo: string;
  approvalId?: string;
}

export class ConnectError extends Error {
  readonly code: 'not_found' | 'forbidden' | 'invalid' | 'unavailable';
  constructor(code: ConnectError['code'], message: string) {
    super(message);
    this.name = 'ConnectError';
    this.code = code;
  }
}

export interface AccountDeps {
  store(): ConnectionStore;
  oneTime(): OneTimeStore;
  credentials(): CredentialStore;
  clients(): McpClientConfig[];
  /** The client id and secret of a server from the settings, if it has some, and where to sign in when that is fixed. */
  own(config: McpClientConfig): { client?: OAuthClientInformationMixed; login?: { address: string; metadata?: AuthorizationServerMetadata } };
  clock: Clock;
  logger: Logger;
  audit(kind: string, detail: Record<string, unknown>, principalId?: string): void;
}

/** What is read of an entry of `auth.providers`. */
export interface ProviderSettings {
  kind: string;
  issuer?: string;
  url?: string;
  client_id: string;
  client_secret?: string;
  client_auth?: string;
}

/** Where people sign in at a provider. GitHub says it in its manual only. */
export function loginAddress(p: ProviderSettings): { address: string; metadata?: AuthorizationServerMetadata } {
  if (p.kind !== 'github') {
    if (!p.issuer) throw new Error(`a provider of the kind '${p.kind}' cannot be used for MCP servers`);
    return { address: p.issuer };
  }
  const address = `${(p.url ?? 'https://github.com').replace(/\/+$/, '')}/login/oauth`;
  return {
    address,
    metadata: {
      issuer: address, authorization_endpoint: `${address}/authorize`, token_endpoint: `${address}/access_token`, response_types_supported: ['code'],
      code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['client_secret_post'],
    },
  };
}

const sameServer = (a: string, b: string): boolean => a.replace(/\/+$/, '') === b.replace(/\/+$/, '');
/** The address without what may change without it being another server. */
const addressOf = (config: McpClientConfig): string => {
  const url = new URL(config.url as string);
  return url.origin + url.pathname;
};

/** What a provider needs to give a key that can be renewed. */
export function extraParams(config: McpClientConfig, loginAddress: string): Record<string, string> {
  return { ...(sameServer(loginAddress, GOOGLE) && { access_type: 'offline', prompt: 'consent' }), ...config.auth.authorize_params };
}

/**
 * Accounts of people at MCP servers (`auth.per: user`): each person signs in at the server themselves, and
 * the agent uses their key for calls it makes for them.
 *
 * A key must land with the person who allowed it. So the browser comes back with a code that is good once, and only together
 * with the secret of the page that began and with the login of the person who began: a sign-in link sent on to
 * somebody else gives their account to nobody.
 */
export class PersonAccounts {
  private readonly deps: AccountDeps;

  constructor(deps: AccountDeps) {
    this.deps = deps;
  }

  private config(id: string): McpClientConfig {
    const config = this.deps.clients().find((c) => c.id === id && c.enabled && perUser(c));
    if (!config) throw new ConnectError('not_found', `there is no service '${id}' that people connect their own account to`);
    return config;
  }

  /** `fetch` for the login server: no redirects, nothing readable on the way, and no way from outside into this computer. */
  private readonly ask = (config: McpClientConfig) => async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = checkedAddress(String(input));
    if (isHere(url) && !isHere(new URL(config.url as string))) throw new Error('the server named a login address on this computer');
    const res = await fetch(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => undefined);
      return new Response(null, { status: 404 });
    }
    return res;
  };

  /** Where to sign in: at the provider of the settings, or where the server says. */
  private async loginServer(config: McpClientConfig, fixed: { address: string; metadata?: AuthorizationServerMetadata } | undefined): Promise<LoginServer> {
    const fetchFn = this.ask(config);
    const server = config.url as string;
    let found: OAuthDiscoveryState;
    if (fixed) {
      const about = await discoverOAuthProtectedResourceMetadata(server, {}, fetchFn).catch(() => undefined);
      const named = about?.authorization_servers ?? [];
      // The key of a provider is for servers that use this provider. Another one could do as it likes with it.
      if (named.length && !named.some((n) => sameServer(n, fixed.address))) {
        throw new ConnectError('invalid', `the server '${config.id}' wants people to sign in at ${named.join(', ')}, not at ${fixed.address} (auth.provider)`);
      }
      const metadata = fixed.metadata ?? (await discoverAuthorizationServerMetadata(fixed.address, { fetchFn }));
      found = { authorizationServerUrl: fixed.address, authorizationServerMetadata: metadata, resourceMetadata: about };
    } else found = await discoverOAuthServerInfo(server, { fetchFn });
    const { resourceMetadata: about, authorizationServerMetadata: metadata } = found;
    if (about && !checkResourceAllowed({ requestedResource: resourceUrlFromServerUrl(server), configuredResource: about.resource })) throw new ConnectError('invalid', `the server '${config.id}' says that it is ${about.resource}`);
    const scope = config.auth.scope ?? about?.scopes_supported?.join(' ');
    return { address: String(found.authorizationServerUrl), ...(metadata ? { metadata } : {}), ...(about ? { resource: about.resource } : {}), ...(scope ? { scope } : {}) };
  }

  /** The id this agent has at the login server: from the settings, or registered there once. */
  private async registered(config: McpClientConfig, login: LoginServer, redirectUri: string): Promise<OAuthClientInformationMixed> {
    const name = JSON.stringify([config.id, login.address, redirectUri]);
    const known = await this.deps.credentials().get<OAuthClientInformationMixed>(CLIENT_KIND, name);
    if (known) return known;
    const made = await registerClient(login.address, {
      metadata: login.metadata, fetchFn: this.ask(config), scope: login.scope,
      clientMetadata: { client_name: 'OneAgento', redirect_uris: [redirectUri], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' },
    });
    await this.deps.credentials().put(CLIENT_KIND, name, made);
    return made;
  }

  /** The first step: where to send the browser of this person. */
  async begin(id: string, by: Principal, input: { returnTo: URL; pageChallenge: string; redirectUri: string; approvalId?: string }): Promise<string> {
    const config = this.config(id);
    if (!mayUseOwnAccounts(by)) throw new ConnectError('forbidden', 'only people who have signed in, and whose role has `connections:own`, can connect an account');
    if (!CHALLENGE.test(input.pageChallenge)) throw new ConnectError('invalid', 'challenge is not a SHA-256 in base64url');
    try {
      const own = this.deps.own(config);
      const login = await this.loginServer(config, own.login);
      const client = own.client ?? (await this.registered(config, login, input.redirectUri));
      const { authorizationUrl, codeVerifier } = await startAuthorization(login.address, {
        metadata: login.metadata, clientInformation: client, redirectUrl: input.redirectUri, ...(login.scope ? { scope: login.scope } : {}), ...(login.resource ? { resource: login.resource } : {}),
      });
      for (const [k, v] of Object.entries(extraParams(config, login.address))) authorizationUrl.searchParams.set(k, v);
      const attempt: Attempt = {
        service: id, userId: by.userId, url: addressOf(config), verifier: codeVerifier, redirectUri: input.redirectUri, login, ...(own.client ? {} : { client }),
        pageChallenge: input.pageChallenge, returnTo: input.returnTo.href, ...(input.approvalId ? { approvalId: input.approvalId } : {}),
      };
      authorizationUrl.searchParams.set('state', await this.deps.oneTime().put(ATTEMPT, attempt, ATTEMPT_MS));
      // The browser is sent there, so it has to be a web page.
      return checkedAddress(authorizationUrl.href).href;
    } catch (err) {
      this.deps.logger.warn(`connecting an account to '${id}' could not begin`, { why: describeError(err) });
      if (err instanceof ConnectError) throw err;
      throw new ConnectError('unavailable', `${titleOf(config)} cannot be connected just now`);
    }
  }

  /** The browser came back: where to send it next. Undefined for a sign-in nobody began here, or a used one. */
  async returned(id: string, query: URLSearchParams): Promise<URL | undefined> {
    const attempt = await this.deps.oneTime().take<Attempt>(ATTEMPT, query.get('state') ?? '');
    // Each server has a return address of its own, so the answer of one can never pass for that of another.
    if (!attempt || attempt.service !== id) return undefined;
    const back = new URL(attempt.returnTo);
    const metadata = attempt.login.metadata as { issuer?: string; authorization_response_iss_parameter_supported?: boolean } | undefined;
    const iss = query.get('iss');
    const wrongIssuer = iss ? metadata?.issuer !== undefined && iss !== metadata.issuer : metadata?.authorization_response_iss_parameter_supported === true;
    const code = query.get('code');
    if (query.get('error') || !code || wrongIssuer) {
      const cancelled = query.get('error') === 'access_denied';
      if (!cancelled) this.deps.logger.warn(`connecting an account to '${id}' did not work`, { why: wrongIssuer ? 'the answer came from another login server' : (query.get('error') ?? 'no code in the answer').slice(0, 200) });
      back.hash = new URLSearchParams({ agento_connect_error: cancelled ? 'cancelled' : 'failed' }).toString();
      return back;
    }
    // Nothing is fetched yet: first the page has to show that it is the one that began.
    back.hash = new URLSearchParams({ agento_connect: await this.deps.oneTime().put(CODE, { ...attempt, code }, CODE_MS) }).toString();
    return back;
  }

  /** The page hands in the code, its own secret and the login of the person. Undefined when they do not belong together. */
  async finish(code: string, verifier: string, by: Principal): Promise<{ service: string; title: string; approvalId?: string } | undefined> {
    const a = await this.deps.oneTime().take<Attempt & { code: string }>(CODE, code);
    if (!a) return undefined;
    if (s256(verifier) !== a.pageChallenge || by.userId !== a.userId || !mayUseOwnAccounts(by)) {
      this.deps.audit('connection.refused', { service: a.service, begunBy: a.userId }, by.id);
      return undefined;
    }
    const config = this.config(a.service);
    const client = a.client ?? this.deps.own(config).client;
    if (addressOf(config) !== a.url || !client) throw new ConnectError('invalid', 'the settings of this service have changed; connect it again');
    let tokens: OAuthTokens;
    try {
      tokens = await exchangeAuthorization(a.login.address, {
        metadata: a.login.metadata, clientInformation: client, authorizationCode: a.code, codeVerifier: a.verifier, redirectUri: a.redirectUri, fetchFn: this.ask(config), ...(a.login.resource ? { resource: a.login.resource } : {}),
      });
    } catch (err) {
      this.deps.logger.warn(`connecting an account to '${a.service}' did not work`, { why: describeError(err) });
      throw new ConnectError('unavailable', `${titleOf(config)} did not give access`);
    }
    await this.deps.store().put(a.service, by.userId, { id: randomUUID(), url: a.url, login: a.login, ...(a.client ? { client: a.client } : {}), ...this.dated(tokens) } satisfies Account);
    this.deps.audit('connection.made', { service: a.service, userId: by.userId }, by.id);
    return { service: a.service, title: titleOf(config), ...(a.approvalId ? { approvalId: a.approvalId } : {}) };
  }

  private dated(tokens: OAuthTokens): Pick<Account, 'tokens' | 'expiresAt'> {
    return { tokens, ...(tokens.expires_in ? { expiresAt: this.deps.clock.now() + tokens.expires_in * 1000 } : {}) };
  }

  private async stored(config: McpClientConfig, userId: string): Promise<StoredConnection<Account> | undefined> {
    const found = await this.deps.store().get<Account>(config.id, userId);
    return found && found.data.url === addressOf(config) ? found : undefined;
  }

  async connected(id: string, userId: string): Promise<boolean> {
    return (await this.stored(this.config(id), userId)) !== undefined;
  }

  /** Which sign-in is used now; a new one gives a new id. */
  async idOf(id: string, userId: string): Promise<string | undefined> {
    return (await this.stored(this.config(id), userId))?.data.id;
  }

  /**
   * A key that is good now. Undefined when there is none (any more): the person has to connect again.
   * `renew`: the server did not accept `renew.refused`.
   */
  async token(id: string, userId: string, renew?: { refused?: string }): Promise<string | undefined> {
    const config = this.config(id);
    for (let tries = 0; tries < 60; tries++) {
      const c = await this.stored(config, userId);
      if (!c) return undefined;
      const { tokens, expiresAt } = c.data;
      const old = renew !== undefined && tokens.access_token === renew.refused;
      if (!old && (expiresAt === undefined || expiresAt - this.deps.clock.now() > RENEW_BEFORE_MS)) return tokens.access_token;
      if (!tokens.refresh_token) {
        if (!old && expiresAt !== undefined && expiresAt > this.deps.clock.now()) return tokens.access_token;
        await this.end(c, 'it ran out and cannot be renewed');
        return undefined;
      }
      if (!(await this.deps.store().claim(c))) {
        // Somebody is renewing it at this moment; theirs is the one to use.
        await new Promise((r) => setTimeout(r, 250));
        continue;
      }
      return await this.renew(config, c, old);
    }
    throw new Error(`the access to ${titleOf(config)} could not be renewed in time`);
  }

  /** `refused`: the key it has now is no good, whatever its date says. */
  private async renew(config: McpClientConfig, c: StoredConnection<Account>, refused: boolean): Promise<string | undefined> {
    const a = c.data;
    try {
      const client = a.client ?? this.deps.own(config).client;
      if (!client) throw new Error('the client id is missing in the settings');
      const tokens = await refreshAuthorization(a.login.address, {
        metadata: a.login.metadata, clientInformation: client, refreshToken: a.tokens.refresh_token as string, fetchFn: this.ask(config), ...(a.login.resource ? { resource: a.login.resource } : {}),
      });
      const { expiresAt: _old, ...rest } = a;
      const data: Account = { ...rest, ...this.dated(tokens) };
      if (!(await this.deps.store().renewed(c, data)) && !(await this.deps.store().get(c.service, c.userId))) {
        // Disconnected in the meantime: then the new key has to end as well.
        await this.revoke({ ...c, data }).catch((e: unknown) => this.deps.logger.info(`the login server of '${config.id}' was not told that a connection ended`, { why: describeError(e) }));
        return undefined;
      }
      return tokens.access_token;
    } catch (err) {
      if (err instanceof InvalidGrantError) {
        await this.end(c, describeError(err));
        return undefined;
      }
      await this.deps.store().renewed(c);
      this.deps.logger.warn(`access to '${config.id}' could not be renewed`, { why: describeError(err) });
      if (!refused && a.expiresAt !== undefined && a.expiresAt > this.deps.clock.now()) return a.tokens.access_token;
      throw new Error(`the access to ${titleOf(config)} could not be renewed just now; try again in a moment`, { cause: err });
    }
  }

  private async end(c: StoredConnection<Account>, why: string): Promise<void> {
    if (await this.deps.store().delete(c.service, c.userId, c.version)) {
      this.deps.audit('connection.ended', { service: c.service, userId: c.userId });
      this.deps.logger.info(`a person has to connect '${c.service}' again`, { why });
    }
  }

  /** The services a person can connect, and which they have. */
  async list(userId: string): Promise<{ service: string; title: string; connected: boolean; connectedAt?: number }[]> {
    return Promise.all(
      this.deps.clients().filter((c) => c.enabled && perUser(c)).map(async (c) => {
        const found = await this.stored(c, userId);
        return { service: c.id, title: titleOf(c), connected: found !== undefined, ...(found ? { connectedAt: found.connectedAt } : {}) };
      }),
    );
  }

  /** Forgets the key here, and asks the login server to end it, where it offers that. */
  async disconnect(service: string, userId: string, by?: Principal): Promise<boolean> {
    const c = await this.deps.store().get<Account>(service, userId);
    const gone = await this.deps.store().delete(service, userId);
    if (gone) this.deps.audit('connection.removed', { service, userId }, by?.id);
    if (c) await this.revoke(c).catch((err: unknown) => this.deps.logger.info(`the login server of '${service}' was not told that a connection ended`, { why: describeError(err) }));
    return gone;
  }

  private async revoke({ service, data: a }: StoredConnection<Account>): Promise<void> {
    const address = (a.login.metadata as { revocation_endpoint?: string } | undefined)?.revocation_endpoint;
    if (!address) return;
    const config = this.deps.clients().find((c) => c.id === service);
    const client = a.client ?? (config ? this.deps.own(config).client : undefined);
    const form = new URLSearchParams({ token: a.tokens.refresh_token ?? a.tokens.access_token });
    if (client) {
      form.set('client_id', client.client_id);
      if (client.client_secret) form.set('client_secret', client.client_secret);
    }
    const url = checkedAddress(address);
    if (isHere(url) && !isHere(new URL(a.url))) return;
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) });
    await res.body?.cancel().catch(() => undefined);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  }

  async eraseUser(userId: string): Promise<number> {
    const all = await this.deps.store().ofUser(userId);
    for (const { service } of all) await this.disconnect(service, userId);
    return all.length;
  }

  /** The server is not in the settings any more. */
  async eraseService(service: string): Promise<void> {
    for (let after = ''; ;) {
      const users = await this.deps.store().usersOf(service, after);
      if (!users.length) return;
      await Promise.all(users.map((u) => this.disconnect(service, u)));
      after = users.at(-1) as string;
    }
  }
}
