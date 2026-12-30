import { z } from 'zod';
import { meta, secretRef } from '@oneagento/config';
import type { ConfigService, SchemaRegistry } from '@oneagento/config';
import { Criticality, ToolMode } from '@oneagento/contracts';
import { BUILTIN_POLICY_PACKS, PolicyPack } from './policy-packs.ts';

const ToolOverride = z.strictObject({
  permission: z.enum(['auto', 'approval_required', 'never']).optional().meta(meta({ description: 'auto runs, approval_required asks first, never is refused.' })),
  criticality: Criticality.optional().meta(meta({ description: 'Risk: low, mid or high.' })),
  modes: z.array(ToolMode).min(1).optional().meta(meta({ description: 'What it does: r (read), w (write), x (run programs), net (reach the network).' })),
  group: z.string().min(1).optional().meta(meta({ description: 'Group it counts as (default mcp:<id>).' })),
});
export type ToolOverride = z.infer<typeof ToolOverride>;

const McpAuth = z.strictObject({
  mode: z.enum(['none', 'oauth']).default('none').meta(meta({ description: '`oauth`: sign in through the browser once; the tokens are kept (encrypted) and refreshed.' })),
  client_id: z.string().optional().meta(meta({ description: 'Your own OAuth client registered with the server. Empty: the server registers one for this instance.' })),
  client_secret: secretRef('Secret of your own OAuth client, if it has one.'),
  scope: z.string().optional().meta(meta({ description: 'Scopes to ask for. Empty: what the server advertises.' })),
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
    if (c.auth.mode === 'oauth' && c.transport === 'stdio') ctx.addIssue({ code: 'custom', path: ['auth', 'mode'], message: 'OAuth sign-in only works for http and sse servers' });
    if (c.transport === 'stdio' && !c.command) ctx.addIssue({ code: 'custom', path: ['command'], message: "transport 'stdio' needs a command" });
    if (c.transport !== 'stdio' && !c.url) ctx.addIssue({ code: 'custom', path: ['url'], message: `transport '${c.transport}' needs a url` });
  });
export type McpClientConfig = z.infer<typeof McpClientConfig>;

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
}
