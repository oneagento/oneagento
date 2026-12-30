import { z } from 'zod';
import { CONFIG, SECRETS } from '@oneagento/config';
import type { ConfigService, SecretResolver } from '@oneagento/config';
import type { Principal } from '@oneagento/contracts';
import { HttpProblem, impactV1, mapValues, notFound, registryOf, removeItem, toV1Secret, toV2Secret, upsertItem } from '@oneagento/server';
import type { RouteModule } from '@oneagento/server';
import type { McpClientConfig } from './config.ts';
import { redirectBase } from './config.ts';
import { MCP_CLIENTS } from './feature.ts';
import { callbackUrl, signInProblem, trackSignIn } from './oauth-routes.ts';

type Item = { id: string; [k: string]: unknown };

const clients = (config: ConfigService) => registryOf(config, 'mcp') as unknown as McpClientConfig[];

/** How v1 listed an MCP server or worker. */
function v1Client(c: McpClientConfig) {
  return {
    name: c.id, transport: c.transport, url: c.url ?? null, command: c.command ?? null, args: c.args, env: mapValues(c.env, toV1Secret), headers: mapValues(c.headers, toV1Secret),
    enabled: c.enabled, disabled_tools: c.disabled_tools, description: c.description, trust: c.trust,
    auth_mode: c.auth.mode, oauth_client_id: c.auth.client_id ?? '', oauth_client_secret: c.auth.client_secret ? toV1Secret(c.auth.client_secret) : '',
  };
}

const V1Client = z.object({
  name: z.string().regex(/^[A-Za-z0-9_-]+$/, 'letters, digits, _ and - only'),
  transport: z.enum(['stdio', 'sse', 'http']).default('stdio'),
  command: z.string().optional(),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).default({}),
  url: z.string().optional(),
  headers: z.record(z.string(), z.string()).default({}),
  description: z.string().default(''),
  auth: z.object({ mode: z.enum(['none', 'oauth']).default('none'), client_id: z.string().max(500).optional(), client_secret: z.string().max(2000).optional() }).loose().optional(),
});
type V1Client = z.infer<typeof V1Client>;

const wantsOAuth = (body: V1Client) => body.auth?.mode === 'oauth';

/** Adds a server (or worker) from a v1 body. Refuses a name that is already used. */
function addClient(config: ConfigService, principal: Principal, body: V1Client, kind: 'mcp' | 'worker', extra: Record<string, unknown> = {}) {
  if (wantsOAuth(body) && body.transport === 'stdio') throw new HttpProblem(422, 'Unprocessable Content', 'OAuth sign-in only works for sse and http servers', { code: 'invalid' });
  if (clients(config).some((c) => c.id === body.name)) throw new HttpProblem(409, 'Conflict', `an MCP server named '${body.name}' already exists`, { code: 'exists' });
  const item: Item = {
    id: body.name, kind, transport: body.transport,
    ...(body.transport === 'stdio' ? { command: body.command, args: body.args, env: mapValues(body.env, toV2Secret) } : { url: body.url, headers: mapValues(body.headers, toV2Secret) }),
    ...(body.description ? { description: body.description } : {}),
    ...(wantsOAuth(body)
      ? { auth: { mode: 'oauth', ...(body.auth?.client_id?.trim() ? { client_id: body.auth.client_id.trim() } : {}), ...(body.auth?.client_secret ? { client_secret: toV2Secret(body.auth.client_secret) } : {}) } }
      : {}),
    ...extra,
  };
  return upsertItem(config, principal, 'mcp', item).result;
}

function patchClient(config: ConfigService, principal: Principal, name: string, change: (c: McpClientConfig) => Partial<McpClientConfig>) {
  const c = clients(config).find((x) => x.id === name);
  if (!c) throw notFound(`no MCP server named '${name}'`);
  return upsertItem(config, principal, 'mcp', { ...(c as unknown as Item), ...change(c) } as Item).result;
}

/** Turns a Claude Desktop / Cursor style `{"mcpServers": {...}}` document into entries. */
export function importEntries(payload: unknown): { name: string; body: V1Client | undefined }[] {
  const root = (payload && typeof payload === 'object' && 'mcpServers' in payload ? (payload as { mcpServers: unknown }).mcpServers : payload) as Record<string, unknown> | undefined;
  if (!root || typeof root !== 'object') return [];
  return Object.entries(root).map(([name, raw]) => {
    const r = (raw ?? {}) as Record<string, unknown>;
    const transport = typeof r.url === 'string' ? (r.type === 'sse' || r.transport === 'sse' ? 'sse' : 'http') : 'stdio';
    const parsed = V1Client.safeParse({ name, transport, command: r.command, args: r.args, env: r.env, url: r.url, headers: r.headers });
    return { name, body: parsed.success ? parsed.data : undefined };
  });
}

/** The built-in policy pack for a server we recognise from its command line or address. */
export function recognisePack(entry: { command?: string | undefined; args?: string[]; url?: string | undefined }): string | undefined {
  const line = [entry.command ?? '', ...(entry.args ?? []), entry.url ?? ''].join(' ');
  if (/server-filesystem\b/.test(line)) return 'filesystem';
  if (/mcp-server-fetch\b/.test(line)) return 'fetch';
  if (/mcp-server-git\b/.test(line)) return 'git';
  if (/github-mcp-server\b|api\.githubcopilot\.com\/mcp/.test(line)) return 'github';
  return undefined;
}

const SECRET_KEY = /key|token|secret|password|passwd|auth|credential|cookie/i;
const isReference = (v: string) => /\$\{secret:[^}]+\}/.test(v);

/**
 * Moves plain-text credentials out of an imported entry: an `env` or `headers` value whose
 * name looks secret is stored as `MCP_<SERVER>_<NAME>` and replaced by a reference, so the
 * config (and its backups and exports) never holds the value itself.
 */
function stashSecrets(entry: V1Client, secrets: SecretResolver | undefined): { entry: V1Client; stored: string[] } {
  if (!secrets) return { entry, stored: [] };
  const stored: string[] = [];
  const stash = (m: Record<string, string>) =>
    Object.fromEntries(
      Object.entries(m).map(([k, v]) => {
        if (!v || isReference(toV2Secret(v) as string) || !SECRET_KEY.test(k)) return [k, v];
        const name = `MCP_${entry.name}_${k}`.toUpperCase().replace(/[^A-Z0-9_]/g, '_');
        secrets.store(name, v);
        stored.push(name);
        return [k, `\${secret:${name}}`];
      }),
    );
  return { entry: { ...entry, env: stash(entry.env), headers: stash(entry.headers) }, stored };
}

export interface ImportResult {
  added: string[];
  skipped: { name: string; reason: string }[];
  /** Secret names created from plain-text values (never the values). */
  secrets: string[];
  /** Servers given a built-in policy pack because they were recognised. */
  packs: Record<string, string>;
}

/**
 * Adds every server from a Claude Desktop / Cursor style `{"mcpServers": {...}}` document.
 * Used by `POST /config/mcp-clients/import` and by `agento mcp import`.
 */
export function importClients(config: ConfigService, principal: Principal, payload: unknown, kind: 'mcp' | 'worker', secrets?: SecretResolver): ImportResult {
  const out: ImportResult = { added: [], skipped: [], secrets: [], packs: {} };
  for (const { name, body: raw } of importEntries(payload)) {
    if (!raw) out.skipped.push({ name, reason: 'not a usable server entry' });
    else if (clients(config).some((c) => c.id === name)) out.skipped.push({ name, reason: 'already exists' });
    else {
      try {
        const pack = kind === 'mcp' ? recognisePack(raw) : undefined;
        const { entry, stored } = stashSecrets(raw, secrets);
        addClient(config, principal, entry, kind, pack ? { policy_pack: pack } : {});
        out.added.push(name);
        out.secrets.push(...stored);
        if (pack) out.packs[name] = pack;
      } catch (err) {
        out.skipped.push({ name, reason: err instanceof Error ? err.message : String(err) });
      }
    }
  }
  return out;
}

/** The v1 routes the web app's Tools page and chat tools menu use for MCP servers. */
export const mcpCompatRoutes: RouteModule = (router, services) => {
  const config = () => services.get(CONFIG);
  const manager = () => services.get(MCP_CLIENTS);
  const status = (name: string) => manager().status().find((s) => s.id === name);
  /** Starts the browser sign-in for a server just added with `auth.mode: oauth`. */
  const signIn = (name: string, req: Parameters<typeof callbackUrl>[1], ownerUserId: string, sessionId?: string) => {
    try {
      const flow = manager().startSignIn(name, { redirectUrl: callbackUrl(redirectBase(config()), req), sessionId });
      trackSignIn(services, flow, ownerUserId);
      return flow;
    } catch (err) {
      return signInProblem(err);
    }
  };

  for (const [base, kind, key] of [['/config/mcp-clients', 'mcp', 'mcp_clients'], ['/config/worker-agents', 'worker', 'worker_agents']] as const) {
    router.add({ method: 'GET', path: base, scope: 'config:read', handler: () => ({ [key]: clients(config()).filter((c) => c.kind === kind).map(v1Client) }) });
    router.add({
      method: 'POST', path: base, scope: 'config:write:mcp', body: V1Client, status: 201,
      handler: ({ principal, body, req }) => {
        const impact = impactV1(addClient(config(), principal, body, kind).impact);
        if (!wantsOAuth(body)) return { ok: true, change_impact: impact, name: body.name, pending: false };
        // The entry is saved first; the web app polls the flow, then opens its address in a popup.
        return { ok: true, change_impact: impact, name: body.name, pending: true, flow_id: signIn(body.name, req, principal.userId).id };
      },
    });
    router.add({
      method: 'DELETE', path: `${base}/:name`, scope: 'config:write:mcp',
      handler: ({ principal, params }) => {
        if (!clients(config()).some((c) => c.id === params.name && c.kind === kind)) throw notFound(`no ${kind === 'mcp' ? 'MCP server' : 'worker agent'} named '${params.name}'`);
        return { ok: true, change_impact: impactV1(removeItem(config(), principal, 'mcp', params.name ?? '').impact), name: params.name };
      },
    });
  }
  router.add({
    method: 'POST', path: '/config/mcp-clients/import', scope: 'config:write:mcp', body: z.object({ payload: z.unknown(), section: z.string().optional() }),
    summary: 'Add every server from a Claude Desktop / Cursor style mcpServers document',
    handler: ({ principal, body }) => {
      const r = importClients(config(), principal, body.payload, body.section === 'worker_agents' ? 'worker' : 'mcp', services.tryGet(SECRETS));
      return { ok: true, added: r.added, skipped: r.skipped, secrets_stored: r.secrets, policy_packs: r.packs, change_impact: 'safe' };
    },
  });
  router.add({
    method: 'POST', path: '/config/mcp-clients/refresh', scope: 'config:write:mcp', summary: 'Reconnect every MCP server',
    handler: async () => {
      for (const c of clients(config()).filter((x) => x.enabled)) await manager().reconnect(c.id);
      return { ok: true, change_impact: 'safe' };
    },
  });

  router.add({
    method: 'GET', path: '/tools', scope: 'config:read',
    handler: () => {
      const row = (c: McpClientConfig) => ({ name: c.id, enabled: c.enabled, disabled_tools: c.disabled_tools, state: status(c.id)?.state ?? 'disabled' });
      return { mcp_clients: clients(config()).filter((c) => c.kind === 'mcp').map(row), worker_agents: clients(config()).filter((c) => c.kind === 'worker').map(row) };
    },
  });
  router.add({
    method: 'GET', path: '/tools/:name', scope: 'config:read',
    handler: ({ params }) => {
      const c = clients(config()).find((x) => x.id === params.name);
      if (!c) throw notFound(`no MCP server named '${params.name}'`);
      const s = status(c.id);
      // Tools are shared by every conversation, so one entry stands for all of them.
      return { name: c.id, section: c.kind === 'worker' ? 'worker_agents' : 'mcp_clients', enabled: c.enabled, disabled_tools: c.disabled_tools, tools: s?.tools ?? [], live_sessions: s?.tools.length ? { all: s.tools.map((name) => ({ name })) } : {} };
    },
  });
  for (const action of ['enable', 'disable'] as const) {
    router.add({
      method: 'PATCH', path: `/tools/:name/${action}`, scope: 'config:write:mcp',
      handler: ({ principal, params }) => ({ ok: true, change_impact: impactV1(patchClient(config(), principal, params.name ?? '', () => ({ enabled: action === 'enable' })).impact), mcp_name: params.name, enabled: action === 'enable' }),
    });
    router.add({
      method: 'PATCH', path: `/tools/:name/tools/:tool/${action}`, scope: 'config:write:mcp',
      handler: ({ principal, params }) => {
        const tool = params.tool ?? '';
        const result = patchClient(config(), principal, params.name ?? '', (c) => ({
          disabled_tools: action === 'enable' ? c.disabled_tools.filter((t) => t !== tool) : [...new Set([...c.disabled_tools, tool])],
        }));
        return { ok: true, change_impact: impactV1(result.impact), mcp_name: params.name, tool_name: tool, enabled: action === 'enable' };
      },
    });
  }
  router.add({
    method: 'POST', path: '/engine/sessions/:sessionId/tools/mcp-client', scope: 'config:write:mcp', session: true, body: V1Client, status: 201,
    summary: 'v1: add an MCP server from a conversation. Its tools become available to every conversation.',
    handler: async ({ principal, session, body, req }) => {
      addClient(config(), principal, body, 'mcp');
      // Progress reaches this conversation over its socket (tool_oauth_authorize_url, then tools_added or tool_oauth_error).
      if (wantsOAuth(body)) return { ok: true, pending: true, session_id: session.id, mcp_name: body.name, flow_id: signIn(body.name, req, principal.userId, session.id).id };
      await manager().reconcile();
      return { ok: true, session_id: session.id, mcp_name: body.name, tools_added: status(body.name)?.tools ?? [], pending: false };
    },
  });
};
