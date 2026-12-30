import { z } from 'zod';
import { HEADER_NAME, checkedAddress } from '@oneagento/auth';
import { meta, secretRef } from '@oneagento/config';
import type { ConfigService, SchemaRegistry } from '@oneagento/config';
import { Criticality, ToolMode } from '@oneagento/contracts';
import { describeError } from '@oneagento/kernel';
import { BUILTIN_POLICY_PACKS, PolicyPack } from './policy-packs.ts';

const ToolOverride = z.strictObject({
  permission: z.enum(['auto', 'approval_required', 'never']).optional().meta(meta({ description: 'auto runs, approval_required asks first, never is refused.' })),
  criticality: Criticality.optional().meta(meta({ description: 'Risk: low, mid or high.' })),
  modes: z.array(ToolMode).min(1).optional().meta(meta({ description: 'What it does: r (read), w (write), x (run programs), net (reach the network).' })),
  group: z.string().min(1).optional().meta(meta({ description: 'Group it counts as (default mcp:<id>).' })),
});
export type ToolOverride = z.infer<typeof ToolOverride>;

export const MCP_AUTH_MODES = ['none', 'oauth', 'oauth_client', 'identity', 'forward'] as const;
/** Set by the connection, or a cookie: browsers send those along with requests that other websites make. */
const NOT_FOR_TOKENS = new Set(['host', 'cookie', 'content-type', 'content-length', 'connection', 'transfer-encoding', 'accept', 'last-event-id', 'mcp-session-id', 'mcp-protocol-version']);
/** What keeps a sign-in safe is not for the settings. */
const OWN_PARAMS = new Set(['client_id', 'redirect_uri', 'response_type', 'response_mode', 'scope', 'state', 'nonce', 'code_challenge', 'code_challenge_method', 'resource', 'request', 'request_uri']);
const tokenHeader = z.string().regex(HEADER_NAME, 'not a header name').transform((h) => h.toLowerCase()).refine((h) => !NOT_FOR_TOKENS.has(h), 'this header cannot carry a token');

const McpAuth = z.strictObject({
  mode: z.enum(MCP_AUTH_MODES).default('none').meta(meta({ description: '`oauth`: sign in through the browser once; the tokens are kept (encrypted) and refreshed. `oauth_client`: a short-lived token for the agent from a login server. `identity`: tells the server who is asking, in a token signed with this agent\'s key. `forward`: passes on a token that your page sends with each message.' })),
  per: z.enum(['agent', 'user']).default('agent').meta(meta({ description: 'oauth: `agent` is one sign-in for everybody. `user`: each person connects their own account, in the chat, and the agent acts with it for them only. They need the right `connections:own`.' })),
  provider: z.string().min(1).optional().meta(meta({ description: 'oauth: a login provider from auth.providers. Its client id and secret are used, and people sign in there and nowhere else.' })),
  authorize_params: z.record(z.string(), z.string()).default({}).meta(meta({ description: 'oauth: extra words for the sign-in page of the provider, if it needs some for a lasting sign-in. Set by itself for Google.' })),
  client_id: z.string().optional().meta(meta({ description: 'oauth: your own OAuth client registered with the server. Empty: the server registers one for this instance. oauth_client: the id this agent has at the login server.' })),
  client_secret: secretRef('oauth, oauth_client: the secret of that client.'),
  scope: z.string().optional().meta(meta({ description: 'oauth, oauth_client: scopes to ask for. Empty: what the server advertises.' })),
  token_url: z.string().min(1).optional().meta(meta({ description: 'oauth_client: where the login server gives out tokens.' })),
  client_auth: z.enum(['basic', 'post']).default('basic').meta(meta({ description: 'oauth_client: send id and secret in the Authorization header (`basic`) or in the form (`post`).' })),
  audience: z.string().optional().meta(meta({ description: 'identity: who the token is for (default: the address of the server). oauth_client: sent along when the login server wants one.' })),
  header: tokenHeader.default('authorization').meta(meta({ description: 'identity, forward: where the server expects the token. In `authorization` it is written as `Bearer <token>`, in another header alone.' })),
  claims: z.array(z.string().min(1)).default([]).meta(meta({ description: 'identity: what else to tell about the person, if the sign-in knows it, e.g. [email, name].' })),
  from: tokenHeader.optional().meta(meta({ description: 'forward: the header your page puts the token in when it sends a message (over a WebSocket: the name in the field `headers`).' })),
  list_token: secretRef('forward: a token of the agent itself, if the server shows its list of tools only with one. Never used for calls.'),
});
export type McpAuth = z.infer<typeof McpAuth>;

export const McpClientConfig = z
  .strictObject({
    id: z.string().regex(/^[A-Za-z0-9_-]+$/, 'letters, digits, _ and - only').meta(meta({ description: 'Your name for the server.' })),
    kind: z.enum(['mcp', 'worker']).default('mcp').meta(meta({ description: '`worker`: an agent served over MCP; its description is put in front of each of its tools.' })),
    transport: z.enum(['stdio', 'http', 'sse']).default('stdio').meta(meta({ description: '`stdio`: a program started here. `http` or `sse`: a server at url.' })),
    command: z.string().min(1).optional().meta(meta({ description: 'stdio: the program to start.' })),
    args: z.array(z.string()).default([]).meta(meta({ description: 'stdio: its arguments. Pin package versions (name@1.2.3), or a new release runs here as soon as it is published.' })),
    cwd: z.string().optional().meta(meta({ description: 'stdio: the folder it starts in, relative to the instance folder.' })),
    env: z.record(z.string(), z.string()).default({}).meta(meta({ secretKeys: true, description: 'Extra environment for a stdio server. Values may be ${secret:NAME}; literal values of names like *_TOKEN or *_KEY are moved to the secret store.' })),
    url: z.url().optional().meta(meta({ description: 'http and sse: the server\'s address.' })),
    headers: z.record(z.string(), z.string()).default({}).meta(meta({ secretKeys: true, description: 'Extra HTTP headers. Values may be ${secret:NAME}; literal values of credential headers (Authorization, *-Token, *-Key) are moved to the secret store.' })),
    enabled: z.boolean().default(true).meta(meta({ description: 'Off: the server is kept in the list but not connected.' })),
    title: z.string().max(60).optional().meta(meta({ description: 'Its name for people, e.g. on the button "Connect Google Calendar". Default: made from the id.' })),
    description: z.string().default('').meta(meta({ description: 'What the server is for. For a worker, the agent sees it with each tool.' })),
    trust: z.enum(['untrusted', 'reviewed']).default('untrusted').meta(meta({ description: '`untrusted`: tools that are not read-only need approval, and results are shown to the model as outside data. `reviewed`: you vouch for this server.' })),
    namespace: z.boolean().default(false).meta(meta({ description: 'Put `<id>__` in front of tool names, so two servers can offer tools with the same name.' })),
    disabled_tools: z.array(z.string()).default([]).meta(meta({ description: 'Tools of this server that are not offered.' })),
    expose_resources: z.boolean().default(true).meta(meta({ description: 'When the server has resources: offer `<id>__list_resources` and `<id>__read_resource` (read-only).' })),
    expose_prompts: z.boolean().default(false).meta(meta({ description: 'When the server has prompts: offer `<id>__list_prompts` and `<id>__get_prompt`. Off, because MCP means prompts to be picked by a person, not by the model.' })),
    policy_pack: z.string().min(1).optional().meta(meta({ description: 'Reviewed rules for a well-known server (`filesystem`, `fetch`, `git`, `github`, or one of mcp.policy_packs). They replace what the server says about its tools; `tools` still wins.' })),
    tools: z.record(z.string(), ToolOverride).default({}).meta(meta({ description: 'Policy per tool (permission, criticality, modes, group), instead of what the server or the policy pack says.' })),
    call_timeout_ms: z.number().int().positive().default(120_000).meta(meta({ description: 'How long one tool call may take.' })),
    auth: McpAuth.prefault({}),
  })
  .superRefine((c, ctx) => {
    const { auth } = c;
    if (auth.mode !== 'none' && c.transport === 'stdio') {
      ctx.addIssue({ code: 'custom', path: ['auth', 'mode'], message: auth.mode === 'oauth' ? 'OAuth sign-in only works for http and sse servers' : `'${auth.mode}' only works for http and sse servers; a program started here gets no headers` });
    }
    if (auth.mode !== 'oauth') {
      if (auth.per === 'user') ctx.addIssue({ code: 'custom', path: ['auth', 'per'], message: "`per: user` is for mode 'oauth'; with 'identity' and 'forward' each person is told apart anyway" });
      if (auth.provider) ctx.addIssue({ code: 'custom', path: ['auth', 'provider'], message: "provider is for mode 'oauth'" });
    }
    if (auth.provider && (auth.client_id || auth.client_secret)) ctx.addIssue({ code: 'custom', path: ['auth', 'provider'], message: 'the provider brings its own client id and secret; remove client_id and client_secret, or provider' });
    for (const key of Object.keys(auth.authorize_params)) if (OWN_PARAMS.has(key)) ctx.addIssue({ code: 'custom', path: ['auth', 'authorize_params', key], message: `'${key}' is set by the sign-in itself${key === 'scope' ? '; use auth.scope' : ''}` });
    const perUser = auth.mode === 'oauth' && auth.per === 'user';
    if (perUser || auth.mode === 'oauth_client' || auth.mode === 'identity' || auth.mode === 'forward') {
      for (const address of [['url', c.url], ['auth', 'token_url', auth.mode === 'oauth_client' ? auth.token_url : undefined]]) {
        const value = address.pop();
        // A token sent in the open could be read and used by others.
        if (value && !value.includes('${')) {
          try {
            checkedAddress(value);
          } catch (err) {
            ctx.addIssue({ code: 'custom', path: address as string[], message: describeError(err) });
          }
        }
      }
      const needs = auth.mode === 'forward' ? (['from'] as const) : auth.mode === 'oauth_client' ? (['token_url', 'client_id', 'client_secret'] as const) : [];
      for (const key of needs) if (!auth[key]) ctx.addIssue({ code: 'custom', path: ['auth', key], message: `mode '${auth.mode}' needs ${key}` });
      const taken = perUser || auth.mode === 'oauth_client' ? 'authorization' : auth.header;
      if (Object.keys(c.headers).some((h) => h.toLowerCase() === taken)) ctx.addIssue({ code: 'custom', path: ['headers'], message: `the header '${taken}' is used by auth.mode '${auth.mode}' already; set auth.header to another one, or remove it here` });
    }
    if (c.transport === 'stdio' && !c.command) ctx.addIssue({ code: 'custom', path: ['command'], message: "transport 'stdio' needs a command" });
    if (c.transport !== 'stdio' && !c.url) ctx.addIssue({ code: 'custom', path: ['url'], message: `transport '${c.transport}' needs a url` });
  });
export type McpClientConfig = z.infer<typeof McpClientConfig>;

/** Whether each person connects an account of their own to this server. */
export const perUser = (c: Pick<McpClientConfig, 'auth'>): boolean => c.auth.mode === 'oauth' && c.auth.per === 'user';
/** "google_calendar" reads as "Google Calendar". */
export const titleOf = (c: Pick<McpClientConfig, 'id' | 'title'>): string => c.title?.trim() || c.id.split(/[_-]+/).filter(Boolean).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');

/** The address a browser comes back to after a sign-in, when one is set. */
export const redirectBase = (config: ConfigService): string | undefined =>
  config.get<string | undefined>('mcp.oauth.redirect_base_url')?.trim() || config.get<string>('server.public_url').trim() || undefined;

export function registerMcpSchema(registry: SchemaRegistry): void {
  registry.section(
    'mcp',
    z
      .object({
        clients: z.array(McpClientConfig).default([]).meta(meta({ mutableBy: 'agent_with_approval', description: 'MCP servers (and worker agents) whose tools the agent can use. The agent may change this list only when a person approved the change (self-config).' })),
        policy_packs: z
          .record(z.string().regex(/^[A-Za-z0-9_-]+$/), PolicyPack)
          .default({})
          .meta(meta({ security: true, description: 'Your own policy packs: glob rules on tool names, chosen per client with `policy_pack`. One named like a built-in pack replaces it.' })),
        env_mode: z
          .enum(['scoped', 'inherit'])
          .default('scoped')
          .meta(meta({ security: true, description: '`scoped`: stdio servers get only basic variables (PATH, HOME, …) plus their own `env`. `inherit`: they get this process\'s whole environment, secrets included.' })),
        connect_timeout_ms: z.number().int().positive().default(30_000).meta(meta({ description: 'How long to wait for a server to start and list its tools.' })),
        first_turn_wait_ms: z.number().int().nonnegative().default(10_000).meta(meta({ description: 'After a start, or after a server is added, how long a turn waits for MCP servers that are still connecting, so the agent has their tools. 0 = never wait.' })),
        health_check_ms: z.number().int().nonnegative().default(60_000).meta(meta({ description: 'How often connected MCP servers are pinged; one that does not answer is restarted. 0 = never.' })),
        oauth: z
          .object({
            flow_ttl_seconds: z.number().int().min(30).max(3600).default(600).meta(meta({ description: 'How long a browser sign-in to an MCP server may take.' })),
            redirect_base_url: z.string().optional().meta(meta({ description: 'Address browsers use to reach this instance, for the sign-in callback (default: server.public_url, else the address the request came in on, or http://localhost:<server.port>).' })),
          })
          .prefault({}),
        server: z
          .object({
            enabled: z.boolean().default(true).meta(meta({ description: 'Offer this agent to MCP clients at /mcp (signed in like any API call) and through `agento mcp serve-stdio`.' })),
            name: z.string().min(1).default('agento').meta(meta({ description: 'Server name MCP clients see.' })),
            default_progress: z.enum(['none', 'summary', 'full']).default('summary').meta(meta({ description: 'What a chat call reports while the agent works, when the client does not say: `none`, `summary` (each tool) or `full` (tools and text).' })),
            reply_timeout_ms: z.number().int().positive().default(300_000).meta(meta({ description: 'How long a chat call waits for the reply. The agent keeps working after it expires.' })),
          })
          .prefault({}),
      })
      .prefault({})
      .meta(meta({ impact: 'live', mutableBy: 'operator' })),
    'mcp',
  );
  registry.crossRef('mcp-policy-packs', (config) => {
    const mcp = (config.mcp ?? {}) as { clients?: { id: string; policy_pack?: string }[]; policy_packs?: Record<string, unknown> };
    const known = new Set([...Object.keys(BUILTIN_POLICY_PACKS), ...Object.keys(mcp.policy_packs ?? {})]);
    return (mcp.clients ?? [])
      .filter((c) => c.policy_pack && !known.has(c.policy_pack))
      .map((c) => ({ path: `mcp.clients[${c.id}].policy_pack`, message: `policy pack '${c.policy_pack}' does not exist (built-in: ${Object.keys(BUILTIN_POLICY_PACKS).join(', ')}; or define it under mcp.policy_packs)` }));
  }, 'mcp');
  registry.crossRef('mcp-auth-provider', (config) => {
    const providers = ((config.auth ?? {}) as { providers?: Record<string, { kind?: string; issuer?: string }> }).providers ?? {};
    return (((config.mcp ?? {}) as { clients?: McpClientConfig[] }).clients ?? []).flatMap((c) => {
      const name = c.auth?.provider;
      if (!name) return [];
      const path = `mcp.clients[${c.id}].auth.provider`;
      const provider = Object.hasOwn(providers, name) ? providers[name] : undefined;
      if (!provider) return [{ path, message: `there is no '${name}' in auth.providers` }];
      return provider.issuer || provider.kind === 'github' ? [] : [{ path, message: `a provider of the kind '${provider.kind}' cannot be used here; write client_id and client_secret instead` }];
    });
  }, 'mcp');
}
