import { randomBytes } from 'node:crypto';
import type { OAuthClientProvider, OAuthDiscoveryState } from '@modelcontextprotocol/sdk/client/auth.js';
import type { AuthorizationServerMetadata, OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import type { CredentialStore } from '@oneagento/store';

/** Credential kind under which MCP OAuth records are kept, one per client id. */
export const OAUTH_KIND = 'mcp_oauth';

export interface OAuthRecord {
  /** The OAuth client this instance is known as to the server (registered or your own). */
  client?: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
  discovery?: OAuthDiscoveryState;
  /** The callback address the tokens were obtained with; reused when reconnecting. */
  redirectUrl?: string;
  signedInAt?: number;
}

/** Thrown when an MCP server needs a browser sign-in and nobody is there to do it. */
export class SignInRequired extends Error {
  constructor(client: string) {
    super(`the MCP server '${client}' needs you to sign in`);
    this.name = 'SignInRequired';
  }
}

export interface ProviderOptions {
  /** The MCP client id (`mcp.clients[].id`). */
  client: string;
  store: CredentialStore;
  redirectUrl: string;
  /** Your own OAuth client, instead of letting the server register one. */
  ownClient?: { clientId: string; clientSecret?: string };
  scope?: string;
  /** The login server, when the settings name one: the client secret goes nowhere else. */
  login?: { address: string; metadata?: AuthorizationServerMetadata };
  /**
   * Interactive sign-in: called with the address to send the user to. Without it, a server
   * that needs a fresh sign-in makes the provider throw `SignInRequired` (and never registers
   * a new client, so it cannot race an interactive sign-in for the same server).
   */
  onAuthorize?: (url: URL) => void;
  now?: () => number;
}

/**
 * What the MCP SDK needs to sign in to a server and stay signed in. The SDK does discovery,
 * registration, PKCE and refresh; this keeps what must survive a restart in the credential
 * store (encrypted) and holds the PKCE verifier in memory for the one flow it belongs to.
 */
export class StoredOAuthProvider implements OAuthClientProvider {
  private readonly o: ProviderOptions;
  private verifier?: string;
  /** Set when sign-in was needed but this provider is not interactive. */
  signInRequired = false;

  constructor(options: ProviderOptions) {
    this.o = options;
  }

  get interactive(): boolean {
    return this.o.onAuthorize !== undefined;
  }

  get redirectUrl(): string {
    return this.o.redirectUrl;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: 'OneAgento',
      redirect_uris: [this.o.redirectUrl],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: this.o.ownClient?.clientSecret ? 'client_secret_post' : 'none',
      ...(this.o.scope ? { scope: this.o.scope } : {}),
    };
  }

  private record(): Promise<OAuthRecord | undefined> {
    return this.o.store.get<OAuthRecord>(OAUTH_KIND, this.o.client);
  }

  private async change(fn: (r: OAuthRecord) => OAuthRecord): Promise<void> {
    await this.o.store.update<OAuthRecord>(OAUTH_KIND, this.o.client, (r) => {
      const next = fn({ ...r });
      return Object.values(next).some((v) => v !== undefined) ? next : undefined;
    });
  }

  state(): string {
    return randomBytes(24).toString('base64url');
  }

  async clientInformation(): Promise<OAuthClientInformationMixed | undefined> {
    const stored = (await this.record())?.client;
    const own = this.o.ownClient;
    if (own) {
      // Keep the stored copy while it is the same client: it carries the issuer the SDK stamped.
      if (stored?.client_id === own.clientId && (stored as { client_secret?: string }).client_secret === own.clientSecret) return stored;
      return {
        client_id: own.clientId,
        ...(own.clientSecret ? { client_secret: own.clientSecret } : {}),
        redirect_uris: [this.o.redirectUrl],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: own.clientSecret ? 'client_secret_post' : 'none',
      };
    }
    if (!stored) {
      // Registering a client is part of signing in; only an interactive sign-in may do it.
      if (!this.interactive) this.needSignIn();
      return undefined;
    }
    // A registration made for another callback address cannot finish a browser sign-in here.
    const uris = (stored as { redirect_uris?: string[] }).redirect_uris;
    if (this.interactive && uris && !uris.includes(this.o.redirectUrl)) return undefined;
    return stored;
  }

  async saveClientInformation(info: OAuthClientInformationMixed): Promise<void> {
    await this.change((r) => ({ ...r, client: info }));
  }

  async tokens(): Promise<OAuthTokens | undefined> {
    return (await this.record())?.tokens;
  }

  async saveTokens(tokens: OAuthTokens): Promise<void> {
    const now = (this.o.now ?? Date.now)();
    await this.change((r) => ({ ...r, tokens, ...(this.interactive ? { redirectUrl: this.o.redirectUrl, signedInAt: now } : {}) }));
  }

  redirectToAuthorization(url: URL): void {
    if (!this.o.onAuthorize) this.needSignIn();
    this.o.onAuthorize(url);
  }

  private needSignIn(): never {
    this.signInRequired = true;
    throw new SignInRequired(this.o.client);
  }

  saveCodeVerifier(verifier: string): void {
    this.verifier = verifier;
  }

  codeVerifier(): string {
    if (!this.verifier) throw new Error('no sign-in is in progress for this server');
    return this.verifier;
  }

  async saveDiscoveryState(state: OAuthDiscoveryState): Promise<void> {
    await this.change((r) => ({ ...r, discovery: state }));
  }

  async discoveryState(): Promise<OAuthDiscoveryState | undefined> {
    const known = (await this.record())?.discovery;
    const { login } = this.o;
    if (!login || known?.authorizationServerUrl === login.address) return known;
    return { authorizationServerUrl: login.address, ...(login.metadata ? { authorizationServerMetadata: login.metadata } : {}) };
  }

  async invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery'): Promise<void> {
    if (scope === 'verifier') {
      this.verifier = undefined;
      return;
    }
    if (scope === 'all') this.verifier = undefined;
    await this.change((r) => ({
      ...r,
      ...(scope === 'all' || scope === 'client' ? { client: undefined } : {}),
      ...(scope === 'all' || scope === 'tokens' ? { tokens: undefined } : {}),
      ...(scope === 'all' || scope === 'discovery' ? { discovery: undefined } : {}),
    }));
  }
}

export type FlowStatus = 'pending' | 'connected' | 'error';

export interface OAuthFlow {
  /** Unguessable: knowing it is what lets a browser poll the flow without signing in. */
  readonly id: string;
  readonly client: string;
  /** The conversation that started it, which is told about progress. */
  readonly sessionId?: string;
  readonly createdAt: number;
  state?: string;
  authorizeUrl?: string;
  status: FlowStatus;
  error?: string;
  finishedAt?: number;
  tools?: string[];
}

interface Waiter {
  resolve(code: string): void;
  reject(err: Error): void;
}

export interface FlowView {
  flow_id: string;
  mcp_name: string;
  status: FlowStatus;
  authorize_url: string | null;
  error: string | null;
}

export const flowView = (f: OAuthFlow): FlowView => ({ flow_id: f.id, mcp_name: f.client, status: f.status, authorize_url: f.status === 'pending' ? (f.authorizeUrl ?? null) : null, error: f.error ?? null });

/**
 * Browser sign-ins in progress, found by flow id (for polling) or by the OAuth `state` the
 * callback brings back (each state works once). Kept in memory: a restart drops sign-ins in
 * progress, which then simply have to be started again. Flows expire, so the registry
 * cannot grow without bound.
 */
export class OAuthFlows {
  private readonly flows = new Map<string, OAuthFlow>();
  private readonly byState = new Map<string, string>();
  private readonly waiters = new Map<string, Waiter>();
  private readonly early = new Map<string, { code?: string; error?: Error }>();
  private readonly watchers = new Set<(flow: OAuthFlow) => void>();
  private readonly now: () => number;
  private readonly ttlMs: () => number;

  constructor(opts: { now: () => number; ttlMs: () => number }) {
    this.now = opts.now;
    this.ttlMs = opts.ttlMs;
  }

  /** Starts a flow; a sign-in still pending for the same server is abandoned. */
  create(client: string, sessionId?: string): OAuthFlow {
    this.sweep();
    for (const f of this.flows.values()) if (f.client === client && f.status === 'pending') this.fail(f, 'a newer sign-in to this server was started');
    const flow: OAuthFlow = { id: randomBytes(18).toString('base64url'), client, sessionId, createdAt: this.now(), status: 'pending' };
    this.flows.set(flow.id, flow);
    return flow;
  }

  /** Calls `fn` whenever a flow learns its address or ends. Returns a function that stops it. */
  watch(fn: (flow: OAuthFlow) => void): () => void {
    this.watchers.add(fn);
    return () => this.watchers.delete(fn);
  }

  private changed(flow: OAuthFlow): void {
    for (const w of this.watchers) {
      try {
        w(flow);
      } catch {
        // a watcher must not break the flow
      }
    }
  }

  /** Records where the user must go, and the state that will bring them back. */
  bind(flow: OAuthFlow, url: URL): void {
    const state = url.searchParams.get('state');
    flow.authorizeUrl = url.toString();
    this.changed(flow);
    if (!state) return;
    if (flow.state) this.byState.delete(flow.state);
    flow.state = state;
    this.byState.set(state, flow.id);
  }

  /** Resolves with the authorization code once the browser comes back, or rejects on error or expiry. */
  waitForCode(flow: OAuthFlow): Promise<string> {
    const early = this.early.get(flow.id);
    if (early) {
      this.early.delete(flow.id);
      return early.error ? Promise.reject(early.error) : Promise.resolve(early.code as string);
    }
    return new Promise<string>((resolve, reject) => {
      const left = flow.createdAt + this.ttlMs() - this.now();
      const timer = setTimeout(() => {
        this.waiters.delete(flow.id);
        reject(new Error('the sign-in was not finished in time'));
      }, Math.max(0, left));
      timer.unref?.();
      this.waiters.set(flow.id, {
        resolve: (code) => (clearTimeout(timer), resolve(code)),
        reject: (err) => (clearTimeout(timer), reject(err)),
      });
    });
  }

  /**
   * The browser came back. Finds the flow by state only, and only once; returns undefined for
   * a state that is unknown, already used or expired.
   */
  callback(state: string, result: { code: string } | { error: string }): OAuthFlow | undefined {
    this.sweep();
    const id = this.byState.get(state);
    if (!id) return undefined;
    this.byState.delete(state);
    const flow = this.flows.get(id);
    if (!flow || flow.status !== 'pending') return undefined;
    const waiter = this.waiters.get(id);
    this.waiters.delete(id);
    const outcome = 'code' in result ? { code: result.code } : { error: new Error(result.error) };
    if (waiter) {
      if (outcome.error) waiter.reject(outcome.error);
      else waiter.resolve(outcome.code as string);
    } else this.early.set(id, outcome);
    return flow;
  }

  succeed(flow: OAuthFlow, tools: string[]): void {
    if (flow.status !== 'pending') return;
    flow.status = 'connected';
    flow.tools = tools;
    flow.finishedAt = this.now();
    this.forgetState(flow);
    this.changed(flow);
  }

  fail(flow: OAuthFlow, error: string): void {
    if (flow.status !== 'pending') return;
    flow.status = 'error';
    flow.error = error;
    flow.finishedAt = this.now();
    this.forgetState(flow);
    this.changed(flow);
    const waiter = this.waiters.get(flow.id);
    this.waiters.delete(flow.id);
    waiter?.reject(new Error(error));
  }

  get(id: string): OAuthFlow | undefined {
    this.sweep();
    return this.flows.get(id);
  }

  list(): OAuthFlow[] {
    this.sweep();
    return [...this.flows.values()];
  }

  private forgetState(flow: OAuthFlow): void {
    if (flow.state) this.byState.delete(flow.state);
    this.early.delete(flow.id);
  }

  /** Pending flows past their time fail; finished ones are kept a while so pollers see the end. */
  private sweep(): void {
    const now = this.now();
    const ttl = this.ttlMs();
    for (const f of this.flows.values()) {
      if (f.status === 'pending' && now - f.createdAt > ttl) this.fail(f, 'the sign-in was not finished in time');
      if (f.finishedAt !== undefined && now - f.finishedAt > ttl) this.flows.delete(f.id);
    }
  }
}
