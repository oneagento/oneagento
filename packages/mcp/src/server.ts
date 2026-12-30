import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { CONFIG } from '@oneagento/config';
import { hasScope, textOf } from '@oneagento/contracts';
import type { EngineEvent, Principal, Session } from '@oneagento/contracts';
import { AGENTS, ENGINE, HUB, INGRESS, TOOLS, computeToolView } from '@oneagento/engine';
import type { Reply } from '@oneagento/engine';
import type { ServiceContainer } from '@oneagento/kernel';
import { CONVERSATIONS } from '@oneagento/store';
import type { McpClientConfig } from './config.ts';

/** Bindings made by MCP callers live under this surface name. */
export const MCP_SURFACE = 'mcp';

export type Progress = 'none' | 'summary' | 'full';

export interface McpServerSettings {
  enabled: boolean;
  name: string;
  default_progress: Progress;
  reply_timeout_ms: number;
}

export class McpToolError extends Error {}

/** A wait as people read it: "300 ms" under a second (not "0s"), whole seconds above. */
export const waitText = (ms: number): string => (ms < 1000 ? `${Math.round(ms)} ms` : `${Math.round(ms / 1000)}s`);

const json = (value: unknown) => JSON.stringify(value, null, 2);
const text = (t: string) => ({ content: [{ type: 'text' as const, text: t }] });

/**
 * The agent as an MCP server: eight tools with the names, parameters and defaults MCP
 * clients already use with the Python version (spec 14 NET-116…124). Every call runs as
 * `principal`, through the same Ingress as any other surface.
 */
export function buildMcpServer(services: ServiceContainer, principal: Principal, version = '0.0.0'): McpServer {
  const config = services.get(CONFIG);
  const settings = () => config.get<McpServerSettings>('mcp.server');
  const store = () => services.get(CONVERSATIONS);
  const server = new McpServer({ name: settings().name, version }, { capabilities: { logging: {} } });

  const progressOf = (value: string): Progress => (['none', 'summary', 'full'].includes(value) ? (value as Progress) : settings().default_progress);

  /** The caller's own conversation by the name they gave it. */
  const find = async (key: string): Promise<Session | undefined> => {
    const s = await store().boundSession(MCP_SURFACE, principal.userId, key);
    return s && s.state !== 'closed' ? s : undefined;
  };

  const opening = new Map<string, Promise<Session>>();
  const ensure = (key: string, opts: { title?: string } = {}): Promise<Session> => {
    const running = opening.get(key);
    if (running) return running;
    const p = (async () => {
      const existing = await find(key);
      if (existing) return existing;
      const session = await services.get(INGRESS).open(principal, { ...opts, surface: MCP_SURFACE });
      await store().bindSession(MCP_SURFACE, principal.userId, key, session.id);
      return session;
    })().finally(() => opening.delete(key));
    opening.set(key, p);
    return p;
  };

  type Notification =
    | { method: 'notifications/message'; params: { level: 'info'; data: string } }
    | { method: 'notifications/progress'; params: { progressToken: string | number; progress: number; message: string } };
  type Extra = { signal: AbortSignal; _meta?: { progressToken?: string | number }; sendNotification: (n: Notification) => Promise<void> };

  /** Without `sessionId`: a conversation for this one task; `started` is told which. */
  const ask = async (sessionId: string | undefined, message: string, opts: { progress: Progress; extra: Extra; agentName?: string; started?: (id: string) => void }): Promise<Reply> => {
    // Log messages as Python sent them; a caller that asked with a progressToken also gets
    // spec progress notifications, counting up per step since the total is unknown.
    const token = opts.extra._meta?.progressToken;
    let step = 0;
    const notify = (data: string) => {
      void opts.extra.sendNotification({ method: 'notifications/message', params: { level: 'info', data } }).catch(() => undefined);
      if (token !== undefined) void opts.extra.sendNotification({ method: 'notifications/progress', params: { progressToken: token, progress: ++step, message: data } }).catch(() => undefined);
    };
    const onEvent = (e: EngineEvent) => {
      if (opts.progress === 'none') return;
      if (e.type === 'tool.call') notify(opts.progress === 'full' ? `[tool_call] ${e.payload.name} ${JSON.stringify(e.payload.args)}` : `[tool_call] ${e.payload.name}`);
      else if (e.type === 'tool.result' && e.payload.status !== 'pending') {
        notify(opts.progress === 'full' ? `[tool_result] ${e.payload.name}: ${e.payload.content.map((c) => (c.type === 'media' ? `[${c.kind}]` : (c.text ?? ''))).join('\n')}` : `[tool_result] ${e.payload.name}`);
      } else if (e.type === 'text.delta' && opts.progress === 'full' && e.payload.text) notify(e.payload.text);
      else if (e.type === 'approval.requested') notify(`[approval_needed] ${e.payload.tool}`);
    };
    const envelope = {
      surface: MCP_SURFACE, principal, target: sessionId ? { sessionId } : {}, content: [{ type: 'text', text: message }],
      ...(opts.agentName ? { author: { kind: 'agent', displayName: opts.agentName } } : {}),
    };
    const timeoutMs = settings().reply_timeout_ms;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_r, reject) => {
      // The turn keeps running; only this wait ends.
      const next = !sessionId ? 'a one-off task has no session to ask again in, so pass a session_id for long tasks' : 'ask again with the same session_id';
      timer = setTimeout(() => reject(new McpToolError(`timed out after ${waitText(timeoutMs)} waiting for a reply; the agent is still working — ${next}`)), timeoutMs);
    });
    try {
      return await Promise.race([services.get(ENGINE).ask(envelope, onEvent, { start: { created: (s) => opts.started?.(s.id) } }), timeout]);
    } finally {
      clearTimeout(timer);
    }
  };

  const replyText = (reply: Reply): string => {
    if (reply.status === 'ok') return reply.text;
    if (reply.status === 'suspended') return `${reply.text ? `${reply.text}\n\n` : ''}[A step is waiting for human approval. Approve or deny it in agento (web, terminal or API), then send another message to continue.]`;
    if (reply.status === 'cancelled') throw new McpToolError('the turn was cancelled');
    throw new McpToolError(reply.text || 'the turn failed');
  };

  const sessionInfo = async (key: string, s: Session) => ({
    session_id: key, message_count: await store().messageCount(s.id), purpose: s.title ?? '',
    created_at: new Date(s.createdAt).toISOString(), last_active: new Date(s.lastActiveAt).toISOString(), busy: services.get(HUB).isBusy(s.id),
  });

  server.registerTool(
    'orchestrate_task',
    {
      description:
        'Run a complete task with the agent and return its final answer. The agent can use all of its tools and take several steps. ' +
        'Leave session_id empty for a one-off task, or pass one to continue an earlier conversation. ' +
        "progress: 'none', 'summary' (tool names) or 'full' (tool arguments, results and text as it is written).",
      inputSchema: { task: z.string(), session_id: z.string().default(''), progress: z.string().default('') },
    },
    async ({ task, session_id, progress }, extra) => {
      const p = progressOf(progress);
      let oneShot: string | undefined;
      try {
        if (p !== 'none') await extra.sendNotification({ method: 'notifications/message', params: { level: 'info', data: `Starting orchestration (progress=${p})...` } });
        const id = session_id ? (await ensure(session_id)).id : undefined;
        return text(replyText(await ask(id, task, { progress: p, extra, started: (made) => { oneShot = made; } })));
      } catch (err) {
        // Python's `Error: …` text, now marked as an MCP error like every other tool's (D-MCP-ERR, spec 14 D11).
        return { ...text(`Error: ${err instanceof Error ? err.message : String(err)}`), isError: true };
      } finally {
        // Closed once its turn is over: a wait that timed out must not cut off the work still running (spec 14 D11).
        if (oneShot) {
          const hub = services.get(HUB);
          const id = oneShot;
          const close = () => hub.submit(id, { t: 'close', reason: 'one-off MCP task finished' }).catch(() => undefined);
          if (hub.isBusy(id)) void hub.idle(id).then(close);
          else await close();
        }
      }
    },
  );

  server.registerTool(
    'create_session',
    {
      description: 'Create a named conversation (or return the existing one with that name) without sending a message. Optionally record its purpose and the name of the agent that will talk in it.',
      inputSchema: { session_id: z.string().min(1), agent_name: z.string().default(''), purpose: z.string().default('') },
    },
    async ({ session_id, agent_name, purpose }) => {
      const session = await ensure(session_id, purpose ? { title: purpose } : {});
      if (purpose && !session.title) await store().updateSession(session.id, { title: purpose });
      // RT-402: the agent joins; the conversation's prompt lists everyone who has.
      if (agent_name) await store().addParticipant(session.id, agent_name);
      const participants = (await store().getSession(session.id))?.participants ?? [];
      const spec = services.get(AGENTS).get(session.agent);
      const view = computeToolView(services.get(TOOLS), { spec, trust: principal.trust, principal, sessionKind: 'chat' });
      return text(json({
        status: 'ok', session_id, participants, message_count: await store().messageCount(session.id),
        purpose: session.title ?? purpose, tools_available: [...view.permitted.keys()], ready: true,
      }));
    },
  );

  server.registerTool(
    'chat',
    {
      description:
        "Send a message in a named conversation (created if needed) and return the agent's reply. If agent_name is given, the message is shown to the agent as coming from that agent. " +
        "progress: 'none', 'summary' or 'full'.",
      inputSchema: { session_id: z.string().min(1), message: z.string().min(1), agent_name: z.string().default(''), progress: z.string().default('') },
    },
    async ({ session_id, message, agent_name, progress }, extra) => {
      const session = await ensure(session_id);
      if (agent_name) await store().addParticipant(session.id, agent_name);
      return text(replyText(await ask(session.id, message, { progress: progressOf(progress), extra, ...(agent_name ? { agentName: agent_name } : {}) })));
    },
  );

  server.registerTool(
    'list_sessions',
    { description: 'List your named conversations with their message counts, purpose, times and whether the agent is working in them.', inputSchema: {} },
    async () => {
      const bound = (await store().bindings(MCP_SURFACE, principal.userId)).filter((b) => b.session.state !== 'closed');
      return text(json(await Promise.all(bound.map((b) => sessionInfo(b.key, b.session)))));
    },
  );

  server.registerTool(
    'get_session_history',
    { description: 'The messages of a named conversation as {role, content} items. last_n > 0 keeps only the last N.', inputSchema: { session_id: z.string().min(1), last_n: z.number().int().default(0) } },
    async ({ session_id, last_n }) => {
      const session = await store().boundSession(MCP_SURFACE, principal.userId, session_id);
      if (!session) return text(json({ error: `Session '${session_id}' not found.` }));
      const messages = (await store().loadMessages(session.id, { limit: 10_000 }))
        .filter((m) => m.role === 'user' || m.role === 'assistant')
        .map((m) => ({ role: m.role === 'user' ? 'human' : 'ai', content: textOf(m.parts) }))
        .filter((m) => m.content);
      return text(json(last_n > 0 ? messages.slice(-last_n) : messages));
    },
  );

  server.registerTool(
    'list_agents',
    { description: 'The agents and MCP servers this agent can delegate to or use.', inputSchema: {} },
    () => {
      const clients = config.get<McpClientConfig[] | undefined>('mcp.clients') ?? [];
      const describe = (c: McpClientConfig) => ({ name: c.id, description: c.description, transport: c.transport, command: c.command ?? '', args: c.args, url: c.url ?? '', enabled: c.enabled });
      return text(json({
        worker_agents: clients.filter((c) => c.kind === 'worker').map(describe),
        mcp_tools: clients.filter((c) => c.kind === 'mcp').map(describe),
        agents: services.get(AGENTS).ids(),
      }));
    },
  );

  server.registerTool(
    'get_status',
    { description: 'What this agent is, which model it uses, and how many of your conversations are active or busy.', inputSchema: {} },
    async () => {
      const models = config.get<{ id: string; provider: string; model: string }[] | undefined>('models') ?? [];
      const position = config.get<string | { model?: string } | undefined>('positions.agent');
      const modelId = typeof position === 'string' ? position : position?.model;
      const model = models.find((m) => m.id === modelId);
      const clients = config.get<McpClientConfig[] | undefined>('mcp.clients') ?? [];
      const bound = (await store().bindings(MCP_SURFACE, principal.userId)).filter((b) => b.session.state !== 'closed');
      const hub = services.get(HUB);
      return text(json({
        agent: { name: settings().name, version, description: services.get(AGENTS).get(services.get(AGENTS).defaultId).description ?? '' },
        model: { provider: model?.provider ?? '', model_name: model?.model ?? '' },
        active_sessions: bound.length,
        busy_sessions: bound.filter((b) => hub.isBusy(b.session.id)).length,
        sessions: await Promise.all(bound.map(async (b) => ({ session_id: b.key, busy: hub.isBusy(b.session.id), message_count: await store().messageCount(b.session.id) }))),
        configured_workers: clients.filter((c) => c.kind === 'worker').map((c) => c.id),
        configured_mcp_tools: clients.filter((c) => c.kind === 'mcp').map((c) => c.id),
      }));
    },
  );

  server.registerTool(
    'close_session',
    { description: 'Close a named conversation. Its history is kept.', inputSchema: { session_id: z.string().min(1) } },
    async ({ session_id }) => {
      const session = await find(session_id);
      if (!session) return text(json({ error: `Session '${session_id}' not found.` }));
      const hub = services.get(HUB);
      hub.cancel(session.id);
      await hub.submit(session.id, { t: 'close', reason: 'closed over MCP' });
      await hub.idle(session.id);
      return text(json({ status: 'ok', message: `Session '${session_id}' closed and history persisted.` }));
    },
  );

  return server;
}

/** Callers need to be able to send messages; reading alone is not enough to use the agent. */
export function mayUseMcp(principal: Principal): boolean {
  return hasScope(principal, 'chat:send');
}
