import { z } from 'zod';
import { secretNamesIn } from '@oneagento/config';
import type { ConfigService } from '@oneagento/config';
import { hasScope } from '@oneagento/contracts';
import type { Principal } from '@oneagento/contracts';
import { defineTool, failure } from '@oneagento/engine';
import type { ToolContext, ToolDefinition, ToolOutput } from '@oneagento/engine';
import { EgressError, EgressGuard } from './egress.ts';

/** The self-config tools (spec 07 §4.8); the web app's Skills panel lists the same names. */
export const SELF_CONFIG_TOOLS = ['set_position_model', 'add_model_reference', 'toggle_tool', 'add_mcp_client_live'] as const;
const POSITIONS = ['agent', 'summarizer', 'heartbeat'] as const;

export interface SelfConfigDeps {
  config: () => ConfigService;
  /** Conversations where an operator switched self-config on for that conversation only. */
  sessions: ReadonlySet<string>;
  /** Checks an MCP server URL the agent supplies (tests). Default: an EgressGuard with `egress.allow_hosts`. */
  egress?: () => Pick<EgressGuard, 'check'>;
}

/** The scope a caller needs for the agent to change settings on their behalf. */
const SCOPE = 'config:write';
const canConfigure = (principal: Pick<Principal, 'scopes'>) => hasScope(principal, SCOPE);
/** Never referenced by an agent-added server, even when listed: the instance's own keys. */
const RESERVED_SECRET = /^AGENTO_/i;

type Item = { id: string } & Record<string, unknown>;

// Python's `secret:NAME` form becomes a reference.
const ref = (v: string) => v.replace(/^secret:([A-Za-z_][A-Za-z0-9_.-]*)$/, '${secret:$1}');
/** env/headers as the approver sees them: references by name, literal values hidden. */
const shown = (m: Record<string, string>) => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, secretNamesIn(ref(v)).length ? ref(v) : '(value hidden)']));

/**
 * Self-configuration (spec 07 §4.8): the agent may change a few settings, through the same
 * ConfigService an operator uses, as actor `agent`. Every tool asks a person first unless the
 * operator listed it in `skills.self_config_always_allow`; either way the change counts as
 * approved, and the setting's own rule (`mutableBy`, locks) still decides — an operator-only
 * setting stays refused. Offered while `skills.self_config_enabled`, or in a conversation an
 * operator enabled it for.
 */
export function selfConfigTools(deps: SelfConfigDeps): ToolDefinition[] {
  const on = (sessionId?: string) => deps.config().get<boolean>('skills.self_config_enabled') || (sessionId !== undefined && deps.sessions.has(sessionId));
  const preApproved = (name: string) => (deps.config().get<string[]>('skills.self_config_always_allow') ?? []).includes(name);
  /** Re-checked when a tool runs: the person this turn acts for must be allowed to change settings (SEC-V02). */
  const refused = (ctx: ToolContext): string | undefined => {
    if (!on(ctx.session.id)) return 'Self-configuration is switched off.';
    if (!canConfigure(ctx.principal)) return `Failed: changing settings needs the '${SCOPE}' permission, which this conversation's user does not have.`;
    return undefined;
  };
  const apply = (ctx: ToolContext, ops: { path: string; value: unknown }[], what: string): ToolOutput => {
    const no = refused(ctx);
    if (no) return failure(no);
    const r = deps.config().patch(ops.map((o) => ({ ...o, reason: `agent self-config in ${ctx.session.id}` })), { kind: 'agent', id: ctx.principal.id, via: 'agent', approved: true });
    if (r.rejected.length) return failure(`Failed: ${r.rejected.map((x) => `${x.path}: ${x.reason}`).join('; ')}`);
    return `OK — ${what} (impact: ${r.impact}).`;
  };
  const list = (path: string): Item[] => [...((deps.config().get<Item[] | undefined>(path) ?? []) as Item[])];
  // Offered only for callers holding config:write (a paired phone, a bot user or another agent never see them).
  const gate = (name: string) => ({
    when: (_spec: unknown, view: { sessionId?: string; principal?: Pick<Principal, 'scopes'> }) => on(view.sessionId) && (!view.principal || canConfigure(view.principal)),
    approvalPolicy: () => (preApproved(name) ? ('skip' as const) : ('ask' as const)),
  });
  return [
    defineTool({
      name: 'set_position_model',
      description: 'Choose which registered model a position uses: agent (conversations), summarizer (compaction) or heartbeat. Takes effect from the next turn.',
      input: z.object({ position: z.string().min(1), model_id: z.string().min(1) }),
      meta: { group: 'self_config', modes: ['w'], criticality: 'mid', permission: 'approval_required' },
      ...gate('set_position_model'),
      execute: ({ position, model_id }, ctx) => {
        const no = refused(ctx);
        if (no) return failure(no);
        if (!(POSITIONS as readonly string[]).includes(position)) return failure(`Unknown position '${position}' — expected agent, summarizer, or heartbeat.`);
        if (!list('models').some((m) => m.id === model_id)) return failure(`Model id '${model_id}' is not registered — add it first with add_model_reference.`);
        return apply(ctx, [{ path: `positions.${position}`, value: model_id }], `positions.${position} set to '${model_id}'`);
      },
    }) as ToolDefinition,
    defineTool({
      name: 'add_model_reference',
      description: 'Register a model of a provider that is already set up (providers hold the keys; the agent cannot add those). Then use set_position_model to use it.',
      input: z.object({
        id: z.string().regex(/^[A-Za-z0-9._-]+$/),
        provider: z.string().min(1).describe('The id of a configured provider.'),
        model: z.string().min(1).describe("The provider's model name."),
        kind: z.enum(['chat', 'embedding']).default('chat'),
        context_window: z.number().int().positive().optional(),
      }),
      meta: { group: 'self_config', modes: ['w'], criticality: 'mid', permission: 'approval_required' },
      ...gate('add_model_reference'),
      execute: (input, ctx) => {
        const no = refused(ctx);
        if (no) return failure(no);
        const providers = list('providers').map((p) => p.id);
        if (!providers.includes(input.provider)) return failure(`Provider '${input.provider}' is not configured — known: ${providers.join(', ') || 'none'}. Ask the user to add it.`);
        const models = list('models');
        if (models.some((m) => m.id === input.id)) return failure(`A model with id '${input.id}' is already registered.`);
        const entry = { id: input.id, provider: input.provider, model: input.model, ...(input.kind !== 'chat' ? { kind: input.kind } : {}), ...(input.context_window ? { context_window: input.context_window } : {}) };
        return apply(ctx, [{ path: 'models', value: [...models, entry] }], `model '${input.id}' registered`);
      },
    }) as ToolDefinition,
    defineTool({
      name: 'toggle_tool',
      description: 'Turn an MCP server on or off, or one of its tools (tool_name).',
      input: z.object({ mcp_name: z.string().min(1), tool_name: z.string().default(''), enabled: z.boolean().default(true) }),
      meta: { group: 'self_config', modes: ['w'], criticality: 'high', permission: 'approval_required' },
      ...gate('toggle_tool'),
      execute: ({ mcp_name, tool_name, enabled }, ctx) => {
        const no = refused(ctx);
        if (no) return failure(no);
        const clients = list('mcp.clients');
        const at = clients.findIndex((c) => c.id === mcp_name);
        if (at < 0) return failure(`Failed: no MCP server '${mcp_name}' (known: ${clients.map((c) => c.id).join(', ') || 'none'}).`);
        const c = { ...(clients[at] as Item) };
        if (tool_name) {
          const off = new Set((c.disabled_tools as string[] | undefined) ?? []);
          if (enabled) off.delete(tool_name);
          else off.add(tool_name);
          c.disabled_tools = [...off];
        } else c.enabled = enabled;
        clients[at] = c;
        return apply(ctx, [{ path: 'mcp.clients', value: clients }], `${mcp_name}${tool_name ? `.${tool_name}` : ''} enabled=${enabled}`);
      },
    }) as ToolDefinition,
    defineTool({
      name: 'add_mcp_client_live',
      description: 'Connect a new MCP server (its tools become available from the next turn). A person sees exactly the command or URL before it is added.',
      input: z.object({
        name: z.string().regex(/^[A-Za-z0-9_-]+$/),
        transport: z.enum(['stdio', 'http', 'sse']).default('stdio'),
        command: z.string().default(''),
        mcp_args: z.array(z.string()).default([]),
        env: z.record(z.string(), z.string()).default({}).describe('Values may be ${secret:NAME}.'),
        url: z.string().default(''),
        headers: z.record(z.string(), z.string()).default({}),
      }),
      meta: { group: 'self_config', modes: ['w', 'x'], criticality: 'high', permission: 'approval_required' },
      ...gate('add_mcp_client_live'),
      // The approver sees which secrets would be handed to the server (names only, never values).
      preview: (a) => (a.transport === 'stdio' ? { name: a.name, run: [a.command, ...a.mcp_args].join(' '), env: shown(a.env) } : { name: a.name, url: a.url, headers: shown(a.headers) }),
      execute: async (a, ctx) => {
        const no = refused(ctx);
        if (no) return failure(no);
        const clients = list('mcp.clients');
        if (clients.some((c) => c.id === a.name)) return failure(`Failed: an MCP server named '${a.name}' already exists.`);
        if (a.transport === 'stdio' && !a.command) return failure('Failed: a stdio server needs a command.');
        if (a.transport !== 'stdio' && !a.url) return failure(`Failed: a ${a.transport} server needs a url.`);
        const values = Object.values(a.transport === 'stdio' ? a.env : a.headers).map(ref);
        const allowed = deps.config().get<string[]>('skills.self_config_secrets') ?? [];
        const forbidden = [...new Set(values.flatMap(secretNamesIn))].filter((n) => RESERVED_SECRET.test(n) || !allowed.includes(n));
        // Only secrets the operator set aside for agent-added servers: never a provider key or a bot token.
        if (forbidden.length) return failure(`Failed: the secret(s) ${forbidden.join(', ')} may not be given to a server the agent adds. An operator can list secrets for this in skills.self_config_secrets.`);
        if (a.transport !== 'stdio') {
          // The same check as any URL the model supplies: no localhost, internal network or cloud metadata.
          try {
            await (deps.egress?.() ?? new EgressGuard({ allowHosts: deps.config().get<string[]>('egress.allow_hosts') ?? [] })).check(a.url);
          } catch (err) {
            if (err instanceof EgressError) return failure(`Failed: ${err.message}`);
            throw err;
          }
        }
        const entry: Item = {
          id: a.name, transport: a.transport,
          ...(a.transport === 'stdio' ? { command: a.command, args: a.mcp_args, env: Object.fromEntries(Object.entries(a.env).map(([k, v]) => [k, ref(v)])) } : { url: a.url, headers: Object.fromEntries(Object.entries(a.headers).map(([k, v]) => [k, ref(v)])) }),
        };
        return apply(ctx, [{ path: 'mcp.clients', value: [...clients, entry] }], `MCP server '${a.name}' added; it connects in the background`);
      },
    }) as ToolDefinition,
  ];
}
