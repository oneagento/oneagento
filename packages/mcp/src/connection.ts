import { createHash } from 'node:crypto';
import { delimiter, dirname, isAbsolute, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { describeError } from '@oneagento/kernel';
import type { FixHint, Logger, ManagedService } from '@oneagento/kernel';
import type { ToolAnnotations } from './classify.ts';
import type { McpClientConfig } from './config.ts';
import type { StoredOAuthProvider } from './oauth.ts';

/** Variables a stdio server gets in `scoped` mode: enough to run, nothing secret. */
export const SCOPED_ENV_KEYS = [
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'APPDATA', 'LOCALAPPDATA', 'HOME', 'USERPROFILE', 'COMSPEC',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'LANG', 'LC_ALL',
];

export function childEnv(mode: 'scoped' | 'inherit', declared: Record<string, string>, parent: Record<string, string | undefined> = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  const wanted = new Set(SCOPED_ENV_KEYS.map((k) => k.toUpperCase()));
  for (const [k, v] of Object.entries(parent)) if (v !== undefined && (mode === 'inherit' || wanted.has(k.toUpperCase()))) out[k] = v;
  // Commands installed beside node (npx, a global agento-mcp) work even when PATH lacks that folder.
  const pathKey = Object.keys(out).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  const nodeDir = dirname(process.execPath);
  const parts = (out[pathKey] ?? '').split(delimiter).filter(Boolean);
  if (!parts.includes(nodeDir)) out[pathKey] = [...parts, nodeDir].join(delimiter);
  return { ...out, ...declared };
}

export interface ResolvedClient {
  config: McpClientConfig;
  env: Record<string, string>;
  headers: Record<string, string>;
  /** Unresolvable `${secret:…}` names; the client is not started while any are missing. */
  missingSecrets: string[];
  cwd?: string;
  /** `auth.list_token`, and the secret of `auth.mode: oauth_client`, resolved. */
  listToken?: string;
  clientSecret?: string;
  /** `auth.client_id` and the resolved `auth.client_secret`, when you bring your own OAuth client. */
  ownClient?: { clientId: string; clientSecret?: string };
}

/** Changes to anything that affects the connection, including secret values, give a new hash. */
export function connectionHash(r: ResolvedClient, envMode: string, policy?: unknown): string {
  return createHash('sha256').update(JSON.stringify([r.config, r.env, r.headers, r.cwd ?? null, envMode, r.ownClient ?? null, r.listToken ?? null, r.clientSecret ?? null, policy ?? null])).digest('hex').slice(0, 16);
}

export interface RemoteTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: ToolAnnotations;
}

/** Besides tools: whether the server advertises resources and prompts. */
export interface ServerOffers {
  resources: boolean;
  prompts: boolean;
}

export interface ConnectionDeps {
  resolved: ResolvedClient;
  envMode: 'scoped' | 'inherit';
  connectTimeoutMs: number;
  logger: Logger;
  /** Called with the server's tools, and what else it offers, each time the connection comes up. */
  onReady(tools: RemoteTool[], offers: ServerOffers): void;
  /** Called when a connection that was up goes away by itself. */
  onLost(err: Error): void;
  /** Called when the connection is closed on purpose or lost: its tools must go. */
  onDown(): void;
  /** For `auth.mode: oauth`: signs requests in, and refreshes or asks for a new sign-in. */
  authProvider?: StoredOAuthProvider;
  /** Shows the server who is calling, on every request. */
  fetch?: typeof fetch;
  /** For the calls of one person; the list of tools is known already. */
  personal?: boolean;
  /** The server needs a browser sign-in; the connection waits (no retries) until one is done. */
  onSignInRequired?(): void | Promise<void>;
  /** A 401 or 403 means that: the list of tools waits for a person to connect an account. */
  waitsForPerson?: boolean;
}

class MissingSecretsError extends Error {
  readonly names: string[];
  constructor(names: string[]) {
    super(`secret${names.length > 1 ? 's' : ''} not set: ${names.join(', ')}`);
    this.name = 'MissingSecretsError';
    this.names = names;
  }
}

/** The HTTP status a server refused a request with, if that is what happened. */
export const refusedWith = (err: unknown): number | undefined => {
  for (let e = err as { code?: unknown; cause?: unknown } | undefined; e; e = e.cause as typeof e) if (typeof e.code === 'number' && e.code >= 400) return e.code;
  return undefined;
};

/** The error of this kind inside another, if there is one. */
export function within<T extends Error>(err: unknown, kind: new (...args: never[]) => T): T | undefined {
  for (let e = err as { cause?: unknown } | undefined; e; e = e.cause as typeof e) if (e instanceof kind) return e;
  return undefined;
}

/** Flattens nested causes into one readable line. */
export function flattenError(err: unknown): string {
  const seen = new Set<unknown>();
  const parts: string[] = [];
  const walk = (e: unknown) => {
    if (!e || seen.has(e)) return;
    seen.add(e);
    if (e instanceof AggregateError) return e.errors.forEach(walk);
    // An error without a message is named by describeError (its name or class).
    parts.push(describeError(e));
    if (e instanceof Error && e.cause) walk(e.cause);
  };
  walk(err);
  return [...new Set(parts)].join('; ');
}

/**
 * One MCP server. Connecting is all-or-nothing: transport, handshake and tool list must all
 * succeed before the tools are announced; on any failure everything opened is closed again.
 */
export class McpConnection implements ManagedService {
  readonly name: string;
  readonly critical = false;
  /** Set by the manager: the connection settings this instance was built from. */
  hash = '';
  private readonly deps: ConnectionDeps;
  private client?: Client;
  /** The client of a start still under way, so `stop()` can end its process too. */
  private connecting?: Client;
  private retired = false;
  private closing = false;
  private stderrTail: string[] = [];
  /** Started, but the server will not talk to us until someone signs in. */
  waitingForSignIn = false;

  constructor(deps: ConnectionDeps) {
    this.deps = deps;
    this.name = `mcp:${deps.resolved.config.id}`;
  }

  get connected(): boolean {
    return this.client !== undefined;
  }

  get serverInfo(): { name: string; version: string } | undefined {
    return this.client?.getServerVersion();
  }

  private transport(): Transport {
    const { config, env, headers, cwd } = this.deps.resolved;
    if (config.transport === 'stdio') {
      const t = new StdioClientTransport({ command: config.command as string, args: config.args, env: childEnv(this.deps.envMode, env), cwd, stderr: 'pipe' });
      t.stderr?.on('data', (chunk: Buffer) => {
        for (const line of String(chunk).split('\n').filter(Boolean)) {
          this.stderrTail.push(line);
          if (this.stderrTail.length > 20) this.stderrTail.shift();
          this.deps.logger.debug('mcp server stderr', { client: config.id, line });
        }
      });
      return t;
    }
    const url = new URL(config.url as string);
    const authProvider = this.deps.authProvider;
    if (config.transport === 'sse') return new SSEClientTransport(url, { requestInit: { headers }, authProvider, ...(this.deps.fetch ? { fetch: this.deps.fetch } : {}) });
    return new StreamableHTTPClientTransport(url, { requestInit: { headers }, authProvider, ...(this.deps.fetch ? { fetch: this.deps.fetch } : {}) });
  }

  async start(): Promise<void> {
    const { config, missingSecrets } = this.deps.resolved;
    if (this.retired) throw new Error('OneAgento is shutting down');
    if (missingSecrets.length) throw new MissingSecretsError(missingSecrets);
    this.closing = false;
    this.stderrTail = [];
    this.waitingForSignIn = false;
    if (this.deps.authProvider) this.deps.authProvider.signInRequired = false;
    const client = new Client({ name: 'agento', version: '0.0.0' });
    const transport = this.transport();
    let up = false;
    client.onclose = () => {
      const wasUp = up && this.client === client;
      this.client = undefined;
      if (!wasUp) return;
      this.deps.onDown();
      if (!this.closing) this.deps.onLost(new Error(`the MCP server closed the connection${this.stderrTail.length ? ` (last output: ${this.stderrTail.at(-1)})` : ''}`));
    };
    this.connecting = client;
    try {
      await client.connect(transport, { timeout: this.deps.connectTimeoutMs });
      const tools = this.deps.personal ? [] : await this.listTools(client);
      this.client = client;
      up = true;
      if (this.deps.personal) return;
      const caps = client.getServerCapabilities() ?? {};
      const offers = { resources: Boolean(caps.resources), prompts: Boolean(caps.prompts) };
      this.deps.onReady(tools, offers);
      if (caps.tools?.listChanged) this.followTools(client, offers);
      this.deps.logger.info('mcp server connected', { client: config.id, tools: tools.length, server: client.getServerVersion()?.name });
    } catch (err) {
      this.closing = true;
      await client.close().catch(() => undefined);
      const provider = this.deps.authProvider;
      if ((provider?.signInRequired && !provider.interactive) || (this.deps.waitsForPerson && [401, 403].includes(refusedWith(err) ?? 0))) {
        // Retrying cannot help; the connection is opened again once someone signs in.
        this.waitingForSignIn = true;
        await this.deps.onSignInRequired?.();
        this.deps.logger.info('mcp server needs sign-in', { client: config.id });
        return;
      }
      const where = config.transport === 'stdio' ? `${config.command} ${config.args.join(' ')}`.trim() : config.url;
      const tail = this.stderrTail.length ? ` — server output: ${this.stderrTail.slice(-3).join(' | ')}` : '';
      throw new Error(`could not connect to '${where}' (${config.transport}): ${flattenError(err)}${tail}`, { cause: err });
    } finally {
      if (this.connecting === client) this.connecting = undefined;
    }
  }

  private async listTools(client: Client): Promise<RemoteTool[]> {
    const tools: RemoteTool[] = [];
    let cursor: string | undefined;
    do {
      const page = await client.listTools(cursor ? { cursor } : undefined, { timeout: this.deps.connectTimeoutMs });
      for (const t of page.tools) {
        tools.push({ name: t.name, description: t.description ?? '', inputSchema: t.inputSchema as Record<string, unknown>, annotations: t.annotations as ToolAnnotations | undefined });
      }
      cursor = page.nextCursor;
    } while (cursor);
    return tools;
  }

  /**
   * A server may add, change or drop tools while it runs and says so. They go through the same
   * rules as at the start. Several notices while one list is being read need only one more read.
   */
  private followTools(client: Client, offers: ServerOffers): void {
    let reading = false;
    let again = false;
    const refresh = async () => {
      if (reading) {
        again = true;
        return;
      }
      reading = true;
      try {
        do {
          again = false;
          const tools = await this.listTools(client);
          if (this.client !== client) return;
          this.deps.onReady(tools, offers);
          this.deps.logger.info('mcp server changed its tools', { client: this.deps.resolved.config.id, tools: tools.length });
        } while (again);
      } catch (err) {
        this.deps.logger.warn('mcp tools could not be read again; the old list stays', { client: this.deps.resolved.config.id, error: flattenError(err) });
      } finally {
        reading = false;
      }
    };
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => void refresh());
  }

  /** For the shutdown: ends a start under way at once and refuses any later one. A live connection is left to `stop()`. */
  async retire(): Promise<void> {
    this.retired = true;
    if (!this.connected) await this.stop();
  }

  async stop(): Promise<void> {
    this.closing = true;
    this.waitingForSignIn = false;
    const client = this.client;
    this.client = undefined;
    if (client) {
      this.deps.onDown();
      await client.close().catch(() => undefined);
    }
    // Closing it makes the start under way fail at once, instead of holding the shutdown for its timeout.
    await this.connecting?.close().catch(() => undefined);
  }

  async call(name: string, args: Record<string, unknown>, opts: { signal: AbortSignal; timeoutMs: number; traceparent?: string; onProgress?: (p: { progress: number; total?: number; message?: string }) => void }): Promise<{ content?: unknown; structuredContent?: unknown; isError?: boolean }> {
    const client = this.client;
    if (!client) throw new Error(`the MCP server '${this.deps.resolved.config.id}' is not connected`);
    // The trace goes along, so a server that traces can join it.
    return (await client.callTool({ name, arguments: args, ...(opts.traceparent ? { _meta: { traceparent: opts.traceparent } } : {}) }, undefined, {
      signal: opts.signal, timeout: opts.timeoutMs,
      // Progress keeps a long call alive and is shown to whoever watches.
      ...(opts.onProgress ? { onprogress: opts.onProgress, resetTimeoutOnProgress: true } : {}),
    })) as { content?: unknown; structuredContent?: unknown; isError?: boolean };
  }

  private live(): Client {
    if (!this.client) throw new Error(`the MCP server '${this.deps.resolved.config.id}' is not connected`);
    return this.client;
  }

  /** One page of the server's resources plus (on the first page) its resource templates. */
  async listResources(cursor: string | undefined, opts: { signal: AbortSignal; timeoutMs: number }) {
    const client = this.live();
    const page = await client.listResources(cursor ? { cursor } : undefined, { signal: opts.signal, timeout: opts.timeoutMs });
    const templates = cursor ? [] : (await client.listResourceTemplates(undefined, { signal: opts.signal, timeout: opts.timeoutMs }).catch(() => ({ resourceTemplates: [] }))).resourceTemplates;
    return { resources: page.resources, templates, nextCursor: page.nextCursor };
  }

  async readResource(uri: string, opts: { signal: AbortSignal; timeoutMs: number }) {
    return this.live().readResource({ uri }, { signal: opts.signal, timeout: opts.timeoutMs });
  }

  async listPrompts(cursor: string | undefined, opts: { signal: AbortSignal; timeoutMs: number }) {
    return this.live().listPrompts(cursor ? { cursor } : undefined, { signal: opts.signal, timeout: opts.timeoutMs });
  }

  async getPrompt(name: string, args: Record<string, string>, opts: { signal: AbortSignal; timeoutMs: number }) {
    return this.live().getPrompt({ name, arguments: args }, { signal: opts.signal, timeout: opts.timeoutMs });
  }

  async healthy(): Promise<boolean> {
    if (this.waitingForSignIn) return true;
    if (!this.client) return false;
    await this.client.ping({ timeout: 10_000 });
    return true;
  }

  fixHint(err: unknown): FixHint | undefined {
    const id = this.deps.resolved.config.id;
    if (err instanceof MissingSecretsError) return { kind: 'env', path: err.names[0], hint: `set it with \`agento secrets set ${err.names[0]} <value>\`` };
    if (this.deps.resolved.config.transport === 'stdio') return { kind: 'config', path: `mcp.clients[${id}].command`, hint: 'check that the command runs on its own in a terminal' };
    const { auth } = this.deps.resolved.config;
    if (auth.mode === 'forward' && !this.deps.resolved.listToken && [401, 403].includes(refusedWith(err) ?? 0)) {
      return { kind: 'config', path: `mcp.clients[${id}].auth.list_token`, hint: 'the server shows its tools only to callers it knows: give the agent a token of its own for that' };
    }
    return { kind: 'config', path: `mcp.clients[${id}].url`, hint: 'check the URL and that the server is running' };
  }
}

export function resolveCwd(cwd: string | undefined, baseDir: string): string | undefined {
  if (!cwd) return undefined;
  return isAbsolute(cwd) ? cwd : resolve(baseDir, cwd);
}
