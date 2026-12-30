import { IDENTITY_KEYS, ONE_TIME, OUTBOUND, POSTURE_RULES } from '@oneagento/auth';
import type { PostureRule } from '@oneagento/auth';
import { CLOCK, CONFIG, REDACTOR, SECRETS } from '@oneagento/config';
import { EVENT_VERSION, newId } from '@oneagento/contracts';
import type { EngineEvent } from '@oneagento/contracts';
import { CREDENTIALS, ConnectionStore, DB, HOUSEKEEPERS, MEDIA, SECURITY_EVENTS } from '@oneagento/store';
import type { Feature } from '@oneagento/config';
import { ABILITIES, EVENT_BUS, PAGE_SECRETS, TOOLS } from '@oneagento/engine';
import { DIAGNOSTICS, token } from '@oneagento/kernel';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { HTTP_ROUTES, HTTP_SERVER, HttpProblem, notFound } from '@oneagento/server';
import type { RouteModule } from '@oneagento/server';
import { z } from 'zod';
import { MCP_AUTH_MODES, redirectBase, registerMcpSchema } from './config.ts';
import type { McpClientConfig } from './config.ts';
import { McpClientManager } from './manager.ts';
import { PersonAccounts } from './accounts.ts';
import { connectionRoutes } from './connection-routes.ts';
import { buildMcpServer } from './server.ts';
import { mcpCompatRoutes } from './compat.ts';
import { oauthRoutes } from './oauth-routes.ts';

export const MCP_CLIENTS = token<McpClientManager>('mcp-clients');
/** Accounts people connected themselves (`mcp.clients[].auth.per: user`). Needs the database. */
export const PERSON_ACCOUNTS = token<PersonAccounts>('person-accounts');

export interface McpFeatureOptions {
  baseDir: string;
  /** Tests make reconnects fast. */
  supervisor?: { baseDelayMs?: number; maxDelayMs?: number; jitter?: number };
}

const EXACT = /^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?$/;

/**
 * The package an `npx` / `uvx` / `bunx` command line fetches when it is not pinned to an exact
 * version (whatever is published next runs with this agent's rights); undefined when
 * it is pinned or is not such a command.
 */
export function unpinnedPackage(command: string | undefined, args: readonly string[] = []): string | undefined {
  const runner = (command ?? '').split(/[\\/]/).pop()?.replace(/\.(cmd|exe)$/i, '') ?? '';
  if (!['npx', 'uvx', 'bunx'].includes(runner)) return undefined;
  let spec: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (a === '--package' || a === '-p' || a === '--from') { spec = args[i + 1]; break; }
    if (a.startsWith('--package=') || a.startsWith('--from=')) { spec = a.slice(a.indexOf('=') + 1); break; }
    if (a.startsWith('-')) continue;
    spec = a;
    break;
  }
  if (!spec) return undefined;
  if (runner === 'uvx') {
    const m = /(==|@)([^=@]+)$/.exec(spec);
    return m && EXACT.test(m[2] as string) ? undefined : spec;
  }
  // npm: name@version, where a scoped name starts with @.
  const at = spec.lastIndexOf('@');
  return at > 0 && EXACT.test(spec.slice(at + 1)) ? undefined : spec;
}

export const mcpPosture: PostureRule = ({ config }) => {
  const clients = config.get<McpClientConfig[] | undefined>('mcp.clients') ?? [];
  const findings = [];
  if (config.get('mcp.env_mode') === 'inherit' && clients.some((c) => c.enabled && c.transport === 'stdio')) {
    findings.push({ code: 'mcp_env_inherit', level: 'warning' as const, message: 'MCP servers started by this instance receive its whole environment, including API keys', fix: 'set mcp.env_mode to scoped and pass what each server needs in its env' });
  }
  for (const c of clients) {
    const pkg = c.enabled && c.transport === 'stdio' ? unpinnedPackage(c.command, c.args) : undefined;
    if (pkg) {
      findings.push({ code: `mcp_unpinned:${c.id}`, level: 'warning' as const, message: `MCP server '${c.id}' runs '${pkg}' without an exact version, so a new release runs here as soon as it is published`, fix: `pin it in mcp.clients[${c.id}].args, for example ${pkg.replace(/@[^@/]*$/, '')}@1.2.3` });
    }
    if (c.enabled && c.transport !== 'stdio' && c.url?.startsWith('http://') && !/^http:\/\/(localhost|127\.|\[::1\])/.test(c.url)) {
      findings.push({ code: `mcp_plain_http:${c.id}`, level: 'warning' as const, message: `MCP server '${c.id}' is reached over unencrypted HTTP`, fix: `use an https:// URL for mcp.clients[${c.id}].url` });
    }
  }
  return findings;
};

/**
 * This agent as an MCP server over streamable HTTP, without server-side MCP sessions: every
 * request is signed in on its own, like any other API call, and conversations are named by
 * the caller (`session_id`), not by the transport.
 */
const mcpEndpoint: RouteModule = (router, services) => {
  router.add({
    method: 'POST', path: '/mcp', scope: 'chat:send', summary: 'This agent as an MCP server (streamable HTTP, no server-side sessions)', errors: [404],
    description: 'A JSON-RPC message per the MCP specification; the answer is JSON or an event stream. Tools: orchestrate_task, create_session, chat, list_sessions, get_session_history, list_agents, get_status, close_session. Every request is signed in on its own.',
    produces: 'application/json',
    handler: async ({ principal, req, reply }) => {
      if (!services.get(CONFIG).get<boolean>('mcp.server.enabled')) throw notFound('the MCP server is switched off (mcp.server.enabled)');
      const server = buildMcpServer(services, principal);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      // Security and CORS headers set for this request still apply once the transport writes the answer.
      for (const [k, v] of Object.entries(reply.getHeaders())) if (v !== undefined) reply.raw.setHeader(k, v as string);
      reply.hijack();
      reply.raw.on('close', () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req.raw, reply.raw, req.body);
    },
  });
  const stateless = () => {
    throw new HttpProblem(405, 'Method Not Allowed', 'this MCP endpoint keeps no sessions; send requests with POST', { code: 'method_not_allowed' });
  };
  router.add({ method: 'GET', path: '/mcp', scope: 'chat:send', hidden: true, handler: stateless });
  router.add({ method: 'DELETE', path: '/mcp', scope: 'chat:send', hidden: true, handler: stateless });
};

const mcpRoutes: RouteModule = (router, services) => {
  router.add({
    method: 'GET', path: '/api/v2/mcp/clients', scope: 'config:read', summary: 'MCP servers: connection state, tools, name clashes',
    response: z.object({
      clients: z.array(z.object({
        id: z.string(), kind: z.enum(['mcp', 'worker']), transport: z.enum(['stdio', 'http', 'sse']), enabled: z.boolean(),
        perUser: z.boolean().describe('Each person connects an account of their own (`auth.per: user`).'),
        state: z.enum(['connected', 'connecting', 'failed', 'disabled', 'sign_in_required']), auth: z.enum(MCP_AUTH_MODES),
        tools: z.array(z.string()), collisions: z.array(z.string()).describe('Tools the server offers that were skipped because another source has that name.'),
        server: z.object({ name: z.string(), version: z.string() }).optional(),
        signedIn: z.boolean().optional().describe('OAuth servers: tokens are stored.'), signedInAt: z.number().int().optional(),
      })),
    }),
    handler: async () => {
      const manager = services.get(MCP_CLIENTS);
      return { clients: await Promise.all(manager.status().map(async (c) => (c.auth === 'oauth' && !c.perUser ? { ...c, ...(await manager.signInState(c.id)) } : c))) };
    },
  });
  router.add({
    method: 'POST', path: '/api/v2/mcp/clients/:id/reconnect', scope: 'config:write:mcp', summary: 'Drop and re-open one MCP connection', errors: [404],
    response: z.object({ reconnecting: z.string() }),
    handler: async ({ params }) => {
      if (!(await services.get(MCP_CLIENTS).reconnect(params.id ?? ''))) throw notFound('no enabled MCP server with that id');
      return { reconnecting: params.id };
    },
  });
};

/** Tools from MCP servers and worker agents (`mcp.clients`). */
export function mcpFeature(options: McpFeatureOptions): Feature {
  return {
    name: 'mcp',
    schema: registerMcpSchema,
    plugin: {
      name: 'mcp',
      requires: ['engine', 'auth'],
      setup(ctx) {
        ctx.register(POSTURE_RULES, 'mcp', mcpPosture);
        ctx.register(ABILITIES, 'mcp', {
          title: 'Tools from other programs, such as calendars, mail or issue trackers (MCP servers)', about: 'calendars, mail, issue trackers, databases, browsers and thousands more, each as a small server.',
          state: () => {
            const on = (s.get(CONFIG).get<McpClientConfig[] | undefined>('mcp.clients') ?? []).filter((c) => c.enabled !== false);
            return { on: on.length > 0, ...(on.length ? { detail: `Set up: ${on.map((c) => c.id).join(', ')}.` } : {}) };
          },
          setup: 'add the server under mcp.clients, for example { id: files, command: npx, args: ["-y", "<package>@<version>"] } or { id: tracker, transport: http, url: https://… }. A server runs with the rights of the agent, so take only one you trust.',
        });
        ctx.register(HTTP_ROUTES, 'mcp', mcpRoutes);
        ctx.register(HTTP_ROUTES, 'mcp-endpoint', mcpEndpoint);
        ctx.register(HTTP_ROUTES, 'mcp-oauth', oauthRoutes);
        ctx.register(HTTP_ROUTES, 'connections', connectionRoutes);
        ctx.register(HTTP_ROUTES, 'mcp-compat-v1', (router, c) => {
          if (c.get(CONFIG).get<boolean>('server.compat_v1') !== false) mcpCompatRoutes(router, c);
        });
        const s = ctx.services;
        ctx.register(HOUSEKEEPERS, 'connections', { eraseUser: async (userId) => (s.has(DB) ? s.get(PERSON_ACCOUNTS).eraseUser(userId) : 0) });
        s.provide(PERSON_ACCOUNTS, (c) => {
          const store = new ConnectionStore(c.get(DB), () => c.get(CREDENTIALS), () => c.get(CLOCK).now());
          return new PersonAccounts({
            store: () => store, oneTime: () => c.get(ONE_TIME), credentials: () => c.get(CREDENTIALS), clock: c.get(CLOCK), logger: ctx.logger,
            clients: () => c.get(CONFIG).get<McpClientConfig[] | undefined>('mcp.clients') ?? [],
            own: (config) => c.get(MCP_CLIENTS).loginOf(config),
            audit: (kind, detail, by) => void c.tryGet(SECURITY_EVENTS)?.append(kind, detail, by).catch(() => undefined),
          });
        });
        const accounts = () => (s.has(DB) ? s.get(PERSON_ACCOUNTS) : undefined);
        s.provide(MCP_CLIENTS, (c) =>
          new McpClientManager({
            config: c.get(CONFIG), secrets: c.get(SECRETS), tools: c.get(TOOLS), diagnostics: c.get(DIAGNOSTICS), logger: ctx.logger, clock: c.get(CLOCK),
            baseDir: options.baseDir, supervisor: options.supervisor, media: () => c.tryGet(MEDIA),
            proof: { identity: () => (c.has(DB) ? c.get(IDENTITY_KEYS) : undefined), outbound: () => c.get(OUTBOUND), accounts },
            accounts,
            oauth: {
              store: () => (c.has(DB) ? c.get(CREDENTIALS) : undefined),
              flowTtlMs: () => c.get(CONFIG).get<number>('mcp.oauth.flow_ttl_seconds') * 1000,
              defaultRedirectUrl: () => {
                const base = redirectBase(c.get(CONFIG));
                const port = c.tryGet(HTTP_SERVER)?.boundPort ?? c.get(CONFIG).get<number>('server.port');
                return `${base ? base.replace(/\/+$/, '') : `http://localhost:${port}`}/oauth/callback`;
              },
              notify: (sessionId, type, payload) => {
                const now = c.get(CLOCK).now();
                c.get(EVENT_BUS).publish({ v: EVENT_VERSION, id: newId('evt', now), seq: 0, sessionId, ts: now, type, payload } as EngineEvent);
              },
            },
          }),
        );
        ctx.onCheck(() => {
          const clients = s.get(CONFIG).get<McpClientConfig[] | undefined>('mcp.clients') ?? [];
          const enabled = clients.filter((c) => c.enabled).length;
          ctx.diagnostics.ok(clients.length ? `${enabled} of ${clients.length} MCP server(s) enabled` : 'no MCP servers configured');
        });
        let unsubscribe: (() => void) | undefined;
        ctx.onStart(async () => {
          const manager = s.get(MCP_CLIENTS);
          s.get(PAGE_SECRETS).want(() => (s.get(CONFIG).get<McpClientConfig[] | undefined>('mcp.clients') ?? []).flatMap((c) => (c.enabled && c.auth.mode === 'forward' && c.auth.from ? [c.auth.from] : [])));
          const redactor = s.tryGet(REDACTOR);
          const mask = () => redactor?.add(...manager.referencedSecrets().map((n) => s.get(SECRETS).lookup(n)));
          mask();
          unsubscribe = s.get(CONFIG).subscribe('mcp.**', () => {
            mask();
            void manager.reconcile();
          });
          // Connecting must not hold up the rest of the instance; each server reports its own state.
          void manager.reconcile();
        });
        // Stdio servers are child processes: they stop in the drain phase, before HTTP and the bots,
        // so they cannot outlive a slow drain, and a call cut off says why.
        const stopAll = async () => {
          unsubscribe?.();
          unsubscribe = undefined;
          if (s.has(MCP_CLIENTS)) await s.get(MCP_CLIENTS).stop();
        };
        ctx.onDrain(stopAll);
        ctx.onStop(stopAll);
      },
    },
  };
}
