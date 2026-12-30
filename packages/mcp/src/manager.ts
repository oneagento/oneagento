import { z } from 'zod';
import { auth } from '@modelcontextprotocol/sdk/client/auth.js';
import type { ConfigService, SecretResolver } from '@oneagento/config';
import { hostListed, secretNamesIn } from '@oneagento/config';
import type { Clock, ContentPart, EventPayload, Principal } from '@oneagento/contracts';
import type { CredentialStore, MediaStore } from '@oneagento/store';
import { defineTool } from '@oneagento/engine';
import type { RegisteredTool, ToolAccount, ToolContext, ToolDefinition, ToolRegistry } from '@oneagento/engine';
import { Supervisor, describeError } from '@oneagento/kernel';
import type { Diagnostics, Logger } from '@oneagento/kernel';
import { classify, toOutcome } from './classify.ts';
import type { McpContent } from './classify.ts';
import { addressParam, findPack } from './policy-packs.ts';
import type { PolicyPack } from './policy-packs.ts';
import { perUser, titleOf } from './config.ts';
import type { McpAuth, McpClientConfig } from './config.ts';
import { extraParams, loginAddress } from './accounts.ts';
import type { AccountDeps, PersonAccounts, ProviderSettings } from './accounts.ts';
import { NeedsPerson, agentProof, isPersonal, personProof, provingFetch, without } from './proof.ts';
import type { Proof, ProofDeps } from './proof.ts';
import { PersonalConnections } from './personal.ts';
import { keepFiles } from './files.ts';
import { McpConnection, connectionHash, flattenError, refusedWith, resolveCwd, within } from './connection.ts';
import { OAUTH_KIND, OAuthFlows, StoredOAuthProvider } from './oauth.ts';
import type { OAuthFlow, OAuthRecord } from './oauth.ts';
import type { RemoteTool, ResolvedClient, ServerOffers } from './connection.ts';

export interface McpClientStatus {
  id: string;
  kind: McpClientConfig['kind'];
  transport: McpClientConfig['transport'];
  enabled: boolean;
  state: 'connected' | 'connecting' | 'failed' | 'disabled' | 'sign_in_required';
  auth: McpAuth['mode'];
  perUser: boolean;
  tools: string[];
  /** Tools the server offers that were not added because another source has that name. */
  collisions: string[];
  server?: { name: string; version: string };
}

/** One tool to add for a server: one of its own, or a resource/prompt tool. */
interface Candidate {
  /** The name config refers to (`disabled_tools`, `tools`, policy packs). */
  remoteName: string;
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  annotations?: RemoteTool['annotations'];
  run(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutcome>;
}
type ToolOutcome = { status: 'ok' | 'error'; content: string | ContentPart[] };

export interface McpManagerDeps {
  config: ConfigService;
  secrets: SecretResolver;
  tools: ToolRegistry;
  diagnostics: Diagnostics;
  logger: Logger;
  clock: Clock;
  /** Relative `cwd` values resolve against this (the instance folder). */
  baseDir: string;
  /** Where pictures and files in tool results are kept; without it the model is told they were left out. */
  media?: () => MediaStore | undefined;
  /** Tests make retries fast. */
  supervisor?: { baseDelayMs?: number; maxDelayMs?: number; jitter?: number };
  /** For servers that are told who is calling (`auth.mode` identity, forward, oauth_client). */
  proof?: ProofDeps;
  /** People's own accounts, for servers with `auth.per: user`. */
  accounts?(): PersonAccounts | undefined;
  /** Tests make personal connections few and short. */
  personal?: { idleMs?: number; max?: number };
  /** Browser sign-in for servers with `auth.mode: oauth`. */
  oauth?: McpOAuthDeps;
}

type SignInEvent = 'mcp.sign_in' | 'mcp.sign_in_failed' | 'mcp.connected';

export interface McpOAuthDeps {
  /** Where tokens are kept; undefined when this instance has no database. */
  store(): CredentialStore | undefined;
  /** Callback address for reconnecting when no browser sign-in has recorded one. */
  defaultRedirectUrl(): string;
  flowTtlMs(): number;
  /** Tells the conversation that started a sign-in how it is going. */
  notify?<T extends SignInEvent>(sessionId: string, type: T, payload: EventPayload<T>): void;
}

/** Where the list of tools of a server with `auth.per: user` comes from. */
const TOOLS_KIND = 'mcp_tools';
interface KnownTools {
  url?: string;
  /** Whose account reads it: somebody who may change the MCP settings. Never used for calls. */
  by: string;
  tools?: RemoteTool[];
  offers?: ServerOffers;
}

const sourceOf = (c: McpClientConfig): string => `${c.kind}:${c.id}`;

interface Live {
  connection: McpConnection;
  config: McpClientConfig;
  /** Opens a connection for one person, for servers that want one. */
  forPerson?(ctx: ToolContext): Promise<{ key: string; hidden?(): string | undefined; open(): McpConnection }>;
  tools: string[];
  collisions: string[];
  signInRequired: boolean;
}

/**
 * Keeps one connection per configured MCP server, in line with live config: adding, changing
 * or removing an entry touches only that entry. A server that drops is reconnected with
 * backoff; while it is down its tools are withdrawn so the model is not offered them.
 */
export class McpClientManager {
  private readonly deps: McpManagerDeps;
  private readonly supervisor: Supervisor;
  private readonly live = new Map<string, Live>();
  private queue: Promise<void> = Promise.resolve();
  private stopped = false;
  private health?: AbortController;
  /** Client ids in config at the last reconcile, to notice entries that were removed. */
  private configured?: Set<string>;
  /** Browser sign-ins in progress (see startSignIn). */
  readonly flows: OAuthFlows;
  readonly personal: PersonalConnections;

  constructor(deps: McpManagerDeps) {
    this.deps = deps;
    this.flows = new OAuthFlows({ now: () => deps.clock.now(), ttlMs: () => deps.oauth?.flowTtlMs() ?? 600_000 });
    this.personal = new PersonalConnections({ clock: deps.clock, logger: deps.logger, ...deps.personal });
    this.supervisor = new Supervisor({ clock: deps.clock, diagnostics: deps.diagnostics, logger: deps.logger }, deps.supervisor);
  }

  private clients(): McpClientConfig[] {
    return this.deps.config.get<McpClientConfig[] | undefined>('mcp.clients') ?? [];
  }

  private resolve(config: McpClientConfig): ResolvedClient {
    const missing: string[] = [];
    const resolveMap = (m: Record<string, string>) =>
      Object.fromEntries(
        Object.entries(m).map(([k, v]) => {
          const r = this.deps.secrets.interpolate(v);
          missing.push(...r.missing);
          return [k, r.value];
        }),
      );
    const one = (v: string | undefined) => (v ? resolveMap({ v }).v : undefined);
    const listToken = config.auth.mode === 'forward' ? one(config.auth.list_token) : undefined;
    const clientSecret = config.auth.mode === 'oauth_client' ? one(config.auth.client_secret) : undefined;
    let ownClient: ResolvedClient['ownClient'];
    const provider = config.auth.mode === 'oauth' ? this.providerOf(config) : undefined;
    if (provider) {
      const secret = provider.client_secret ? this.deps.secrets.interpolate(provider.client_secret) : undefined;
      missing.push(...(secret?.missing ?? []));
      ownClient = { clientId: provider.client_id, ...(secret?.value ? { clientSecret: secret.value } : {}) };
    } else if (config.auth.mode === 'oauth' && config.auth.client_id) {
      const secret = config.auth.client_secret ? this.deps.secrets.interpolate(config.auth.client_secret) : undefined;
      missing.push(...(secret?.missing ?? []));
      ownClient = { clientId: config.auth.client_id, ...(secret?.value ? { clientSecret: secret.value } : {}) };
    }
    return { config, env: resolveMap(config.env), headers: resolveMap(config.headers), missingSecrets: missing, cwd: resolveCwd(config.cwd, this.deps.baseDir), ownClient, listToken, clientSecret };
  }

  /** The settings of `auth.provider`. */
  private providerOf(config: McpClientConfig): ProviderSettings | undefined {
    const all = this.deps.config.get<Record<string, ProviderSettings> | undefined>('auth.providers') ?? {};
    const { provider } = config.auth;
    if (!provider) return undefined;
    if (!Object.hasOwn(all, provider)) throw new Error(`there is no '${provider}' in auth.providers`);
    return all[provider];
  }

  /** The client id of a server from the settings, and the login server when the settings fix it. */
  loginOf(config: McpClientConfig): ReturnType<AccountDeps['own']> {
    const provider = this.providerOf(config);
    const { ownClient, missingSecrets } = this.resolve(config);
    if (ownClient && missingSecrets.length) throw new Error(`secret not set: ${missingSecrets.join(', ')}`);
    const how = provider?.client_auth === 'basic' || provider?.client_auth === 'post' ? { token_endpoint_auth_method: `client_secret_${provider.client_auth}` } : {};
    return {
      ...(ownClient ? { client: { client_id: ownClient.clientId, ...(ownClient.clientSecret ? { client_secret: ownClient.clientSecret } : {}), ...how } } : {}),
      ...(provider ? { login: loginAddress(provider) } : {}),
    };
  }

  /** The OAuth provider for a server; interactive when `onAuthorize` is given. */
  private async provider(resolved: ResolvedClient, interactive?: { redirectUrl: string; onAuthorize(url: URL): void }): Promise<StoredOAuthProvider | undefined> {
    const store = this.deps.oauth?.store();
    if (resolved.config.auth.mode !== 'oauth' || perUser(resolved.config) || !store || !this.deps.oauth) return undefined;
    const fixed = this.providerOf(resolved.config);
    const login = fixed && loginAddress(fixed);
    const recorded = interactive ? undefined : (await store.get<OAuthRecord>(OAUTH_KIND, resolved.config.id))?.redirectUrl;
    return new StoredOAuthProvider({
      client: resolved.config.id, store, ownClient: resolved.ownClient, scope: resolved.config.auth.scope, now: () => this.deps.clock.now(),
      redirectUrl: interactive?.redirectUrl ?? recorded ?? this.deps.oauth.defaultRedirectUrl(),
      onAuthorize: interactive && ((url) => {
        for (const [k, v] of Object.entries(extraParams(resolved.config, login?.address ?? ''))) url.searchParams.set(k, v);
        interactive.onAuthorize(url);
      }),
      ...(login ? { login } : {}),
    });
  }

  /** Brings connections in line with config. Calls run one after another. */
  reconcile(): Promise<void> {
    this.watchHealth();
    this.queue = this.queue.then(() => this.doReconcile()).catch((err: unknown) => this.deps.logger.error('mcp reconcile failed', { error: describeError(err) }));
    // Done after each server's first attempt; the retries of one that is down hold nobody up.
    const waitMs = this.deps.config.get<number | undefined>('mcp.first_turn_wait_ms') ?? 0;
    if (waitMs > 0 && this.clients().some((c) => c.enabled)) this.deps.tools.expect(this.queue, this.deps.clock.now() + waitMs);
    return this.queue;
  }

  /**
   * Pings every connected server each `mcp.health_check_ms`: one that does not answer
   * (a hung process, a dead socket nobody noticed) is restarted with the usual backoff.
   */
  private watchHealth(): void {
    if (this.health || this.stopped) return;
    const abort = new AbortController();
    this.health = abort;
    const loop = async () => {
      while (!abort.signal.aborted) {
        const every = this.deps.config.get<number | undefined>('mcp.health_check_ms') ?? 60_000;
        await this.deps.clock.sleep(every > 0 ? every : 60_000, abort.signal);
        if (every > 0 && !this.stopped) await this.supervisor.checkHealth();
      }
    };
    void loop().catch((err: unknown) => {
      if (!abort.signal.aborted) this.deps.logger.warn('mcp health checks stopped', { error: describeError(err) });
    });
  }

  private async doReconcile(): Promise<void> {
    if (this.stopped) return;
    const envMode = this.deps.config.get<'scoped' | 'inherit'>('mcp.env_mode');
    const connectTimeoutMs = this.deps.config.get<number>('mcp.connect_timeout_ms');
    const desired: { service: McpConnection; configHash: string }[] = [];
    const keep = new Set<string>();
    for (const config of this.clients()) {
      if (!config.enabled) continue;
      const resolved = this.resolve(config);
      // The chosen pack is part of the hash, so editing it re-applies its rules.
      const hash = connectionHash(resolved, envMode, this.pack(config));
      const current = this.live.get(config.id);
      keep.add(config.id);
      if (current && current.connection.hash === hash) {
        desired.push({ service: current.connection, configHash: hash });
        continue;
      }
      const known = perUser(config) ? await this.knownTools(config) : undefined;
      const proof = perUser(config) ? this.listProof(config, known?.by) : this.deps.proof ? agentProof(config, resolved.listToken, this.deps.proof) : undefined;
      const entry: Live = { config, forPerson: this.forPerson(resolved, envMode, connectTimeoutMs), tools: [], collisions: [], signInRequired: false, connection: undefined as unknown as McpConnection };
      const connection = new McpConnection({
        resolved, envMode, connectTimeoutMs, logger: this.deps.logger,
        authProvider: await this.provider(resolved),
        ...(proof ? { fetch: provingFetch(config.url as string, proof) } : {}),
        ...(perUser(config) ? { waitsForPerson: true } : {}),
        onSignInRequired: async () => {
          entry.signInRequired = true;
          if (perUser(config)) {
            // People use it with their own accounts; only the list cannot be read anew.
            const kept = await this.knownTools(config);
            if (kept?.tools) return this.addTools(entry, kept.tools, kept.offers);
            this.deps.diagnostics.for(`mcp:${config.id}:sign-in`).degraded(`the tools of '${config.id}' are not known yet`, {
              fix: { kind: 'auth', path: `mcp.clients[${config.id}]`, hint: 'connect your own account once in the web app, under Settings → My accounts: the list of tools is read with it' },
            });
            return;
          }
          this.deps.diagnostics.for(`mcp:${config.id}:sign-in`).degraded(`MCP server '${config.id}' needs you to sign in`, {
            fix: { kind: 'auth', path: `mcp.clients[${config.id}]`, hint: `sign in from the Tools page, or POST /api/v2/mcp/clients/${config.id}/sign-in` },
          });
        },
        onReady: (tools, offers) => {
          entry.signInRequired = false;
          this.deps.diagnostics.clear(`mcp:${config.id}:sign-in`);
          this.addTools(entry, tools, offers);
          if (known) void this.deps.oauth?.store()?.put(TOOLS_KIND, config.id, { url: config.url, by: known.by, tools, offers } satisfies KnownTools).catch((err: unknown) => this.deps.logger.warn('the list of tools could not be kept', { client: config.id, error: describeError(err) }));
        },
        onDown: () => this.removeTools(entry),
        onLost: (err) => this.supervisor.reportFailure(connection.name, err),
      });
      connection.hash = hash;
      entry.connection = connection;
      if (current) {
        this.removeTools(current);
        this.personal.drop(config.id);
      }
      this.live.set(config.id, entry);
      desired.push({ service: connection, configHash: hash });
    }
    for (const [id, entry] of this.live) {
      if (keep.has(id)) continue;
      this.removeTools(entry);
      this.personal.drop(id);
      this.live.delete(id);
      this.deps.diagnostics.clear(`mcp:${id}:collisions`);
      this.deps.diagnostics.clear(`mcp:${id}:sign-in`);
    }
    await this.supervisor.reconcile(desired);
    await this.forgetRemoved();
  }

  private forPerson(resolved: ResolvedClient, envMode: 'scoped' | 'inherit', connectTimeoutMs: number): Live['forPerson'] {
    const { config } = resolved;
    if (!isPersonal(config)) return undefined;
    return async (ctx) => {
      if (!this.deps.proof) throw new Error(`auth.mode '${config.auth.mode}' is not available here`);
      const proof = await personProof(config, ctx, this.deps.proof);
      return {
        key: proof.key, ...(proof.hidden ? { hidden: proof.hidden } : {}),
        open: () => new McpConnection({
          resolved, envMode, connectTimeoutMs, logger: this.deps.logger, personal: true, fetch: provingFetch(config.url as string, proof),
          onReady: () => undefined, onDown: () => undefined, onLost: () => undefined,
        }),
      };
    };
  }

  private async knownTools(config: McpClientConfig): Promise<KnownTools | undefined> {
    const known = await this.deps.oauth?.store()?.get<KnownTools>(TOOLS_KIND, config.id);
    return known && (known.url === undefined || known.url === config.url) ? known : undefined;
  }

  /** Reads the list of tools with the account of the person who set the server up. Some servers show it to anybody. */
  private listProof(config: McpClientConfig, by: string | undefined): Proof {
    let last: string | undefined;
    return {
      key: 'list', renewable: by !== undefined,
      headers: async (renew) => {
        const token = by === undefined ? undefined : await this.deps.accounts?.()?.token(config.id, by, renew ? { refused: last } : undefined);
        last = token;
        return { ...(token && { authorization: `Bearer ${token}` }) };
      },
    };
  }

  /** Somebody who may change the settings connected their account: from now on the list of tools can be read with it. */
  async learnTools(id: string, userId: string): Promise<void> {
    const config = this.clients().find((c) => c.id === id);
    const store = this.deps.oauth?.store();
    if (!config || !perUser(config) || !store || this.live.get(id)?.connection.connected) return;
    const known = await this.knownTools(config);
    await store.put(TOOLS_KIND, id, { ...known, url: config.url, by: userId } satisfies KnownTools);
    await this.reconnect(id);
  }

  /** Runs a call on the connection it belongs on: the one of the person who asks, where the server wants to know them. */
  private async on<T>(entry: Live, ctx: ToolContext, run: (c: McpConnection) => Promise<T>): Promise<T> {
    const { config } = entry;
    if (!isPersonal(config)) return run(entry.connection);
    const person = await entry.forPerson?.(ctx);
    if (!person) throw new Error('not connected');
    try {
      return without(await this.personal.use(config.id, person.key, person.open, run), person.hidden?.());
    } catch (err) {
      const needs = within(err, NeedsPerson);
      if (needs) throw needs;
      if (refusedWith(err) === 401 && perUser(config)) {
        // Renewed just now, and still not wanted: the person has to allow it again.
        await this.deps.accounts?.()?.disconnect(config.id, ctx.principal.userId);
        throw new NeedsPerson(`${titleOf(config)} did not accept the account of the person who asks. Call the tool again, so that they are asked to connect it anew.`);
      }
      if (refusedWith(err) === 401 && config.auth.mode === 'forward') {
        throw new NeedsPerson(`'${config.id}' did not accept the sign-in of the person who asks; it has probably ended. Ask them to sign in again on the page and to repeat the message.`);
      }
      const hidden = person.hidden?.();
      if (!hidden) throw err;
      // Without the cause: a server may repeat the person's token in its error, and causes are written to the log.
      // eslint-disable-next-line preserve-caught-error
      throw new Error(without(describeError(err), hidden));
    }
  }

  /**
   * A server removed from config takes its stored sign-in with it. Skipped while the MCP
   * config has problems, so a broken edit cannot wipe everyone's tokens.
   */
  private async forgetRemoved(): Promise<void> {
    const now = new Set(this.clients().map((c) => c.id));
    const before = this.configured;
    this.configured = now;
    const store = this.deps.oauth?.store();
    if (!before || !store || this.deps.config.issues().some((i) => i.severity !== 'info' && (!i.path || i.path.startsWith('mcp')))) return;
    for (const id of before) {
      if (now.has(id)) continue;
      await store.delete(TOOLS_KIND, id).catch(() => false);
      void this.deps.accounts?.()?.eraseService(id).catch((err: unknown) => this.deps.logger.warn('accounts of a removed server could not be deleted', { client: id, error: describeError(err) }));
      if (await store.delete(OAUTH_KIND, id).catch(() => false)) this.deps.logger.info('mcp sign-in forgotten with its removed server', { client: id });
    }
  }

  /**
   * Resources and prompts, offered as read-only tools named `<id>__…` (always prefixed: every
   * server would otherwise offer the same names). Policy packs and `tools` overrides apply to
   * them under those names too.
   */
  private extraTools(entry: Live, offers: ServerOffers): Candidate[] {
    const { config } = entry;
    const out: Candidate[] = [];
    const opts = (ctx: ToolContext) => ({ signal: ctx.signal, timeoutMs: config.call_timeout_ms });
    const readOnly = { readOnlyHint: true, openWorldHint: false };
    const json = (value: unknown) => toOutcome(config, { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] });
    const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
    const named = (n: string) => ({ remoteName: `${config.id}__${n}`, name: `${config.id}__${n}` });
    if (offers.resources && config.expose_resources) {
      out.push({
        ...named('list_resources'), annotations: readOnly,
        description: `List the resources (files, records, documents) MCP server '${config.id}' offers, with their URIs. Read one with ${config.id}__read_resource.`,
        parameters: { type: 'object', properties: { cursor: { type: 'string', description: "From a previous page's nextCursor." } } },
        run: async (args, ctx) => {
          const page = await this.on(entry, ctx, (c) => c.listResources(str(args.cursor), opts(ctx)));
          return json({
            resources: page.resources.map((r) => ({ uri: r.uri, name: r.name, ...(r.description ? { description: r.description } : {}), ...(r.mimeType ? { mimeType: r.mimeType } : {}) })),
            ...(page.templates.length ? { templates: page.templates.map((t) => ({ uriTemplate: t.uriTemplate, name: t.name, ...(t.description ? { description: t.description } : {}) })) } : {}),
            ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
          });
        },
      });
      out.push({
        ...named('read_resource'), annotations: readOnly,
        description: `Read one resource from MCP server '${config.id}' by its URI.`,
        parameters: { type: 'object', properties: { uri: { type: 'string', description: 'The resource URI.' } }, required: ['uri'] },
        run: async (args, ctx) => {
          const uri = str(args.uri);
          if (!uri) return { status: 'error', content: 'uri is required' };
          const r = await this.on(entry, ctx, (c) => c.readResource(uri, opts(ctx)));
          return this.outcome(config, { content: r.contents.map((c) => ({ type: 'resource', resource: c })) }, ctx);
        },
      });
    }
    if (offers.prompts && config.expose_prompts) {
      out.push({
        ...named('list_prompts'), annotations: readOnly,
        description: `List the prompt templates MCP server '${config.id}' offers. Fill one in with ${config.id}__get_prompt.`,
        parameters: { type: 'object', properties: { cursor: { type: 'string' } } },
        run: async (args, ctx) => {
          const page = await this.on(entry, ctx, (c) => c.listPrompts(str(args.cursor), opts(ctx)));
          return json({ prompts: page.prompts.map((p) => ({ name: p.name, ...(p.description ? { description: p.description } : {}), arguments: p.arguments ?? [] })), ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) });
        },
      });
      out.push({
        ...named('get_prompt'), annotations: readOnly,
        description: `Fill in one prompt template from MCP server '${config.id}' and return its messages.`,
        parameters: { type: 'object', properties: { name: { type: 'string' }, arguments: { type: 'object', additionalProperties: { type: 'string' } } }, required: ['name'] },
        run: async (args, ctx) => {
          const name = str(args.name);
          if (!name) return { status: 'error', content: 'name is required' };
          const raw = (args.arguments && typeof args.arguments === 'object' ? args.arguments : {}) as Record<string, unknown>;
          const r = await this.on(entry, ctx, (c) => c.getPrompt(name, Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, String(v)])), opts(ctx)));
          const lines = r.messages.map((m) => `[${m.role}] ${m.content.type === 'text' ? m.content.text : `(${m.content.type} content)`}`);
          return toOutcome(config, { content: [{ type: 'text', text: [r.description ?? '', ...lines].filter(Boolean).join('\n') }] });
        },
      });
    }
    return out;
  }

  /** A result as the engine takes it, with its pictures and files stored as attachments. */
  private async outcome(config: McpClientConfig, result: { content?: unknown; structuredContent?: unknown; isError?: boolean }, ctx: ToolContext): Promise<ToolOutcome> {
    const { items, parts } = await keepFiles(Array.isArray(result.content) ? (result.content as McpContent[]) : [], ctx, this.deps.media?.());
    const { status, content } = toOutcome(config, { ...result, content: items });
    return { status, content: [...content, ...parts] };
  }

  /** The person confirms steps taken with their own account themselves. */
  private account(config: McpClientConfig): ToolAccount {
    const connected = async (p: Principal) => (await this.deps.accounts?.()?.connected(config.id, p.userId)) ?? false;
    return { service: config.id, title: titleOf(config), ...(perUser(config) ? { connected } : {}) };
  }

  private pack(config: McpClientConfig): PolicyPack | undefined {
    return findPack(config.policy_pack, this.deps.config.get<Record<string, PolicyPack> | undefined>('mcp.policy_packs'));
  }

  /** Whether a call goes to a site the operator listed. The server opens it, and follows redirects as it likes. */
  private siteListed(address: unknown): boolean {
    const url = typeof address === 'string' ? URL.parse(address) : null;
    return url !== null && hostListed(this.deps.config.get<string[] | undefined>('egress.auto_approve') ?? [], url);
  }

  private toolName(config: McpClientConfig, name: string): string {
    return config.namespace ? `${config.id}__${name}` : name;
  }

  private addTools(entry: Live, remote: RemoteTool[], offers: ServerOffers = { resources: false, prompts: false }): void {
    const { config } = entry;
    const source = sourceOf(config);
    const defs: ToolDefinition[] = [];
    const collisions: string[] = [];
    const pack = this.pack(config);
    const candidates: Candidate[] = remote.map((t) => ({
      remoteName: t.name,
      name: this.toolName(config, t.name),
      description: config.kind === 'worker' && config.description.trim() ? `${config.description.trim()}\n\nTool specific details: ${t.description}` : t.description,
      parameters: t.inputSchema.type === 'object' ? t.inputSchema : { type: 'object', properties: {}, ...t.inputSchema },
      annotations: t.annotations,
      run: async (args, ctx) =>
        this.outcome(config, await this.on(entry, ctx, (c) => c.call(t.name, args, {
          signal: ctx.signal, timeoutMs: config.call_timeout_ms, ...(ctx.traceparent ? { traceparent: ctx.traceparent } : {}),
          ...(ctx.progress ? { onProgress: (p: { progress: number; total?: number; message?: string }) => ctx.progress?.(p) } : {}),
        })), ctx),
    }));
    candidates.push(...this.extraTools(entry, offers));
    for (const t of candidates) {
      if (config.disabled_tools.includes(t.remoteName)) continue;
      const name = t.name;
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(name)) {
        collisions.push(`${t.remoteName} (name not usable with model providers)`);
        continue;
      }
      const existing = this.deps.tools.get(name);
      if (existing && existing.source !== source && !this.takeOver(entry, existing)) {
        collisions.push(`${t.remoteName} (already provided by ${existing.source})`);
        continue;
      }
      // The client's own rule for a tool has the last word, over the pack's too.
      const address = config.tools[t.remoteName]?.permission ? undefined : addressParam(pack, t.remoteName);
      defs.push(
        defineTool({
          name,
          description: t.description || `Tool '${t.remoteName}' from MCP server '${config.id}'.`,
          // The server validates arguments against its own schema; here they only need to be an object.
          input: z.record(z.string(), z.unknown()),
          parameters: t.parameters,
          meta: classify(config, t.remoteName, t.annotations, pack),
          ...(isPersonal(config) ? { account: this.account(config) } : {}),
          ...(address ? { approvalPolicy: (args: Record<string, unknown>) => (this.siteListed(args[address]) ? 'skip' as const : 'ask' as const) } : {}),
          timeoutMs: config.call_timeout_ms,
          execute: async (args, ctx) => {
            try {
              return await t.run(args, ctx);
            } catch (err) {
              if (this.stopped) return { status: 'error', content: `MCP server '${config.id}' was stopped because OneAgento is shutting down; whether '${t.remoteName}' finished is unknown.` };
              if (err instanceof NeedsPerson) return { status: 'error', content: err.message };
              return { status: 'error', content: `MCP server '${config.id}' failed: ${describeError(err)}` };
            }
          },
        }) as ToolDefinition,
      );
    }
    this.deps.tools.removeSource(source, false);
    for (const d of defs) this.deps.tools.add(d, { source, priority: 200 });
    entry.tools = defs.map((d) => d.name);
    entry.collisions = collisions;
    this.reportCollisions(entry);
  }

  /**
   * Of two servers with a tool of the same name, the first in the config provides it, whichever
   * connected first. True when `entry` took the name from a server further down.
   */
  private takeOver(entry: Live, existing: RegisteredTool): boolean {
    const order = this.clients().map((c) => c.id);
    const holder = [...this.live.values()].find((e) => sourceOf(e.config) === existing.source);
    if (!holder || order.indexOf(holder.config.id) < order.indexOf(entry.config.id)) return false;
    this.deps.tools.remove(existing.name);
    holder.tools = holder.tools.filter((n) => n !== existing.name);
    holder.collisions.push(`${existing.name} (already provided by ${sourceOf(entry.config)})`);
    this.reportCollisions(holder);
    return true;
  }

  private reportCollisions({ config, collisions }: Live): void {
    if (collisions.length) {
      this.deps.diagnostics.for(`mcp:${config.id}:collisions`).degraded(`${collisions.length} tool(s) from '${config.id}' were not added`, {
        detail: collisions.join('\n'),
        fix: { kind: 'config', path: `mcp.clients[${config.id}].namespace`, hint: 'set namespace: true to prefix this server\'s tool names, or list them in disabled_tools' },
      });
    } else this.deps.diagnostics.clear(`mcp:${config.id}:collisions`);
  }

  private removeTools(entry: Live): void {
    this.deps.tools.removeSource(sourceOf(entry.config));
    entry.tools = [];
  }

  status(): McpClientStatus[] {
    return this.clients().map((c) => {
      const entry = this.live.get(c.id);
      const state = this.supervisor.state(`mcp:${c.id}`);
      return {
        id: c.id, kind: c.kind, transport: c.transport, enabled: c.enabled, auth: c.auth.mode, perUser: perUser(c),
        state: !c.enabled ? 'disabled' : entry?.connection.connected || (perUser(c) && entry?.tools.length) ? 'connected' : entry?.signInRequired ? 'sign_in_required' : state === 'backoff' ? 'failed' : 'connecting',
        tools: entry?.tools ?? [], collisions: entry?.collisions ?? [],
        ...(entry?.connection.serverInfo ? { server: entry.connection.serverInfo } : {}),
      };
    });
  }

  /** Closes and re-opens one connection (after fixing the server, or to pick up new tools). */
  async reconnect(id: string): Promise<boolean> {
    const entry = this.live.get(id);
    if (!entry) return false;
    this.live.delete(id);
    this.removeTools(entry);
    this.personal.drop(id);
    await this.supervisor.remove(entry.connection.name);
    await this.reconcile();
    return true;
  }

  /** Names of secrets the configured clients refer to (for redaction). */
  referencedSecrets(): string[] {
    return this.clients().flatMap((c) => [...Object.values(c.env), ...Object.values(c.headers), c.auth.client_secret ?? '', c.auth.list_token ?? ''].flatMap((v) => secretNamesIn(v)));
  }

  /**
   * Starts a browser sign-in to an OAuth server. Returns at once; the flow says where to send
   * the user (`authorizeUrl`) once the server has been asked, and ends `connected` or `error`.
   * Nothing waits on a browser except this flow: the server's regular connection is reopened
   * when the sign-in succeeds.
   */
  startSignIn(id: string, opts: { redirectUrl: string; sessionId?: string }): OAuthFlow {
    const config = this.clients().find((c) => c.id === id);
    if (!config) throw new SignInError(`no MCP server named '${id}'`, 'not_found');
    if (config.auth.mode !== 'oauth') throw new SignInError(`the MCP server '${id}' does not use OAuth (set auth.mode: oauth)`, 'invalid');
    if (perUser(config)) throw new SignInError(`each person connects their own account to '${id}' (Settings → My accounts, or POST /api/v2/connections/${id})`, 'invalid');
    if (!this.deps.oauth?.store()) throw new SignInError('OAuth sign-in needs the database, which this instance does not have', 'unavailable');
    const flow = this.flows.create(id, opts.sessionId);
    void this.runSignIn(flow, config, opts.redirectUrl);
    return flow;
  }

  private notify<T extends SignInEvent>(flow: OAuthFlow, type: T, payload: EventPayload<T>): void {
    if (flow.sessionId) this.deps.oauth?.notify?.(flow.sessionId, type, payload);
  }

  private async runSignIn(flow: OAuthFlow, config: McpClientConfig, redirectUrl: string): Promise<void> {
    const resolved = this.resolve(config);
    const log = this.deps.logger;
    try {
      if (resolved.missingSecrets.length) throw new Error(`secret${resolved.missingSecrets.length > 1 ? 's' : ''} not set: ${resolved.missingSecrets.join(', ')}`);
      const provider = await this.provider(resolved, {
        redirectUrl,
        onAuthorize: (url) => {
          this.flows.bind(flow, url);
          log.info('mcp sign-in waiting for the browser', { client: config.id, flow: flow.id });
          this.notify(flow, 'mcp.sign_in', { client: config.id, flowId: flow.id, url: url.toString() });
        },
      });
      if (!provider) throw new Error('OAuth sign-in is not available');
      let offered: string[] = [];
      const probe = () =>
        new McpConnection({
          resolved, envMode: this.deps.config.get<'scoped' | 'inherit'>('mcp.env_mode'), connectTimeoutMs: this.deps.config.get<number>('mcp.connect_timeout_ms'), logger: log,
          authProvider: provider, onReady: (tools) => (offered = tools.map((t) => t.name)), onLost: () => undefined, onDown: () => undefined,
        });
      let connection = probe();
      try {
        await connection.start();
      } catch (err) {
        // No address to send the user to means the failure was not about signing in.
        if (!flow.authorizeUrl) throw err;
        const code = await this.flows.waitForCode(flow);
        await auth(provider, { serverUrl: config.url as string, authorizationCode: code, ...(config.auth.scope ? { scope: config.auth.scope } : {}) });
        connection = probe();
        await connection.start();
      }
      await connection.stop();
      // The regular connection picks up the tokens now stored.
      if (!(await this.reconnect(config.id))) await this.reconcile();
      const tools = this.status().find((s) => s.id === config.id)?.tools ?? offered;
      this.flows.succeed(flow, tools);
      log.info('mcp sign-in finished', { client: config.id, tools: tools.length });
      this.notify(flow, 'mcp.connected', { client: config.id, flowId: flow.id, tools });
    } catch (err) {
      this.flows.fail(flow, flattenError(err));
      log.warn('mcp sign-in failed', { client: config.id, error: flow.error });
      this.notify(flow, 'mcp.sign_in_failed', { client: config.id, flowId: flow.id, error: flow.error ?? flattenError(err) });
    }
  }

  /** Whether each OAuth server has stored tokens, and since when. */
  async signInState(id: string): Promise<{ signedIn: boolean; signedInAt?: number }> {
    const record = await this.deps.oauth?.store()?.get<OAuthRecord>(OAUTH_KIND, id);
    return { signedIn: Boolean(record?.tokens), ...(record?.signedInAt ? { signedInAt: record.signedInAt } : {}) };
  }

  /** Forgets the tokens (and registration) for a server; it needs a new sign-in afterwards. */
  async signOut(id: string): Promise<boolean> {
    const removed = (await this.deps.oauth?.store()?.delete(OAUTH_KIND, id)) ?? false;
    await this.reconnect(id);
    return removed;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.health?.abort();
    // A server that is still connecting would hold the queue until its timeout.
    await Promise.all([this.personal.stop(), ...[...this.live.values()].map((e) => e.connection.retire())]);
    await this.queue;
    await this.supervisor.stopAll(5000);
    for (const entry of this.live.values()) this.removeTools(entry);
    this.live.clear();
  }
}

export class SignInError extends Error {
  readonly code: 'not_found' | 'invalid' | 'unavailable';
  constructor(message: string, code: SignInError['code']) {
    super(message);
    this.name = 'SignInError';
    this.code = code;
  }
}
