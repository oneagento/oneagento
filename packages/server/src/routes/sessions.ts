import { z } from 'zod';
import { ContentPartInput, hasScope } from '@agento/contracts';
import { AGENTS, APPROVALS, ApprovalError, CONTEXT, ENGINE, EVENT_BUS, HOUSEKEEPING, HUB, IngressError, compactionSettings, modelFor, redactValue } from '@agento/engine';
import { CONFIG } from '@agento/config';
import { httpContext } from '@agento/auth';
import type { EngineEvent } from '@agento/contracts';
import { newId } from '@agento/contracts';
import { LIVE_CONNECTIONS } from '../live.ts';
import { PRESENCE } from '../presence.ts';
import { REDACTOR } from '@agento/config';
import type { ServiceContainer } from '@agento/kernel';
import { CONVERSATIONS } from '@agento/store';
import type { PendingCall } from '@agento/store';
import { decodeCursor, page } from '../cursor.ts';
import { HttpProblem, notFound } from '../http.ts';
import type { RouteContext, RouteModule } from '../http.ts';
import { Approval, Cursor, EventEnvelope, Messages, NextCursor, Receipt, Reply, SessionView } from '../schemas.ts';
import { Session } from '@agento/contracts';

const INGRESS_STATUS: Record<IngressError['code'], [number, string]> = {
  forbidden: [403, 'Forbidden'], not_found: [404, 'Not Found'], closed: [409, 'Conflict'], invalid: [400, 'Bad Request'], rate_limited: [429, 'Too Many Requests'],
  budget_exceeded: [429, 'Too Many Requests'],
  busy: [429, 'Too Many Requests'],
};
const APPROVAL_STATUS: Record<ApprovalError['code'], [number, string]> = { not_found: [404, 'Not Found'], forbidden: [403, 'Forbidden'], already_resolved: [409, 'Conflict'] };

/** Turns engine refusals into HTTP answers. */
export async function translate<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof IngressError) throw new HttpProblem(INGRESS_STATUS[err.code][0], INGRESS_STATUS[err.code][1], err.message, { code: err.code, ...(err.retryAfter !== undefined ? { retryAfter: err.retryAfter } : {}) });
    if (err instanceof ApprovalError) throw new HttpProblem(APPROVAL_STATUS[err.code][0], APPROVAL_STATUS[err.code][1], err.message, { code: err.code });
    throw err;
  }
}

const SendBody = z
  .object({
    text: z.string().min(1).optional(),
    content: z.array(ContentPartInput).min(1).optional(),
    agent: z.string().max(200).optional(),
    idempotencyKey: z.string().max(200).optional(),
    /** Hold the request open until the agent has answered. */
    wait: z.boolean().default(false),
  })
  .refine((b) => Boolean(b.text) !== Boolean(b.content), { message: 'give exactly one of text and content' });

const Paging = z.object({ limit: z.coerce.number().int().min(1).max(500).default(100) });

/** A tool call's arguments as shown to people: known secret values masked. */
export function shown(services: ServiceContainer, value: unknown): unknown {
  const redactor = services.tryGet(REDACTOR);
  return redactor ? redactValue(value, (t) => redactor.text(t)) : value;
}

/**
 * Stops a conversation and erases it: its messages, events, files, log, memory summaries and
 * sub-agent conversations (fixes spec 09 D4).
 */
export async function deleteConversation(services: ServiceContainer, session: Session): Promise<void> {
  await services.get(HOUSEKEEPING).eraseSession(session);
}

export const approvalView = (services: ServiceContainer) => (p: PendingCall) => ({
  approvalId: p.ref, sessionId: p.sessionId, tool: p.tool, preview: shown(services, p.preview ?? null), createdAt: p.createdAt, expiresAt: p.expiresAt ?? null,
});

export const sessionRoutes: RouteModule = (router, services) => {
  const store = () => services.get(CONVERSATIONS);

  const send = async (ctx: RouteContext<z.infer<typeof SendBody>>, sessionId?: string) => {
    const { body } = ctx;
    const header = ctx.req.headers['idempotency-key'];
    const envelope = {
      surface: 'api', principal: ctx.principal,
      target: { ...(sessionId ? { sessionId } : {}), ...(body.agent ? { agent: body.agent } : {}) },
      content: body.content ?? [{ type: 'text', text: body.text }],
      idempotencyKey: body.idempotencyKey ?? (typeof header === 'string' ? header : undefined),
    };
    if (body.wait) return translate(() => services.get(ENGINE).ask(envelope));
    const receipt = await translate(() => services.get(ENGINE).send(envelope));
    void ctx.reply.status(202);
    return receipt;
  };

  router.add({
    method: 'POST', path: '/api/v2/messages', scope: 'chat:send', body: SendBody, summary: 'Send a message; starts a new conversation', response: z.union([Reply, Receipt]), errors: [409, 429],
    description: 'Answers 202 with a receipt at once, or with `wait: true` holds the request until the agent has answered. An `Idempotency-Key` header (or `idempotencyKey`) makes a retried delivery harmless.',
    ownIdempotency: true,
    handler: (ctx) => send(ctx),
  });
  router.add({
    method: 'POST', path: '/api/v2/sessions/:sessionId/messages', scope: 'chat:send', session: true, body: SendBody, summary: 'Send a message to a conversation', response: z.union([Reply, Receipt]), errors: [409, 429],
    ownIdempotency: true,
    handler: (ctx) => send(ctx, ctx.session.id),
  });

  router.add({
    method: 'GET', path: '/api/v2/sessions', scope: 'sessions:own', summary: 'Your conversations, newest first (`all=true` with `sessions:all`: everyone\'s)',
    response: z.object({ sessions: z.array(Session), nextCursor: NextCursor }),
    query: Paging.extend({ all: z.enum(['true', 'false']).default('false'), cursor: Cursor }),
    handler: async ({ principal, query }) => {
      if (query.all === 'true' && !hasScope(principal, 'sessions:all')) throw new HttpProblem(403, 'Forbidden', "this credential does not allow 'sessions:all'", { code: 'forbidden' });
      const found = await store().listSessions({ ...(query.all === 'true' ? {} : { ownerUserId: principal.userId }), limit: query.limit + 1, ...(query.cursor ? { before: decodeCursor(query.cursor) } : {}) });
      const { rows, nextCursor } = page(found, query.limit, (x) => [x.lastActiveAt, x.id]);
      return { sessions: rows, nextCursor };
    },
  });
  router.add({
    method: 'GET', path: '/api/v2/sessions/:sessionId', scope: 'sessions:own', session: true, summary: 'One conversation', response: SessionView,
    handler: ({ session }) => ({ ...session, busy: services.get(HUB).isBusy(session.id) }),
  });
  router.add({
    method: 'PATCH', path: '/api/v2/sessions/:sessionId', scope: 'sessions:own', session: true, body: z.object({ title: z.string().max(200).nullable() }), summary: 'Rename a conversation', response: Session,
    handler: async ({ session, body }) => {
      await store().updateSession(session.id, { title: body.title });
      return store().getSession(session.id);
    },
  });
  router.add({
    method: 'DELETE', path: '/api/v2/sessions/:sessionId', scope: 'sessions:own', session: true, summary: 'Stop and delete a conversation', status: 204,
    handler: ({ session }) => deleteConversation(services, session),
  });
  router.add({
    method: 'POST', path: '/api/v2/sessions/:sessionId/cancel', scope: 'chat:send', session: true, summary: 'Stop the running turn', response: z.object({ cancelled: z.boolean() }),
    handler: async ({ session }) => ({ cancelled: await services.get(HUB).requestCancel(session.id) }),
  });
  const CompactResult = z.object({
    status: z.enum(['completed', 'failed', 'skipped', 'noop']), reason: z.string().optional(), tokensBefore: z.number().optional(), tokensAfter: z.number().optional(),
    messagesRemoved: z.number().int().optional(), toolResultsCleared: z.number().int().optional(), summaryMessageId: z.string().optional(),
  }).meta({ id: 'CompactResult' });
  router.add({
    method: 'POST', path: '/api/v2/sessions/:sessionId/compact', scope: 'chat:send', session: true, body: z.object({ instructions: z.string().max(2000).optional() }).default({}),
    summary: 'Compact the conversation now (or right after its running turn)', response: CompactResult,
    description: 'Older messages are summarized and old large tool results cleared, so the conversation takes less of the model\'s window. `instructions` says what the summary must keep. Nothing is deleted: the full conversation stays stored.',
    handler: ({ session, body, principal }) => services.get(HUB).compact(session.id, body.instructions, principal),
  });
  router.add({
    method: 'PUT', path: '/api/v2/sessions/:sessionId/model', scope: 'chat:send', session: true, body: z.object({ modelId: z.string().min(1).max(200).nullable() }),
    summary: 'Use another model for this conversation (null: back to the agent\'s own)', response: z.object({ sessionId: z.string(), modelId: z.string().nullable() }),
    errors: [422],
    description: '`modelId` is the id of a `models:` entry. The change applies from the next model call; a turn that is running finishes with the model it started with. Emits `session.model_changed`.',
    handler: async ({ session, body }) => {
      const models = services.get(CONFIG).get<{ id: string; kind?: string }[] | undefined>('models') ?? [];
      const model = body.modelId ? models.find((m) => m.id === body.modelId) : undefined;
      if (body.modelId && !model) throw new HttpProblem(422, 'Unprocessable Content', `no model '${body.modelId}' is configured; models: ${models.filter((m) => !m.kind || m.kind === 'chat').map((m) => m.id).join(', ') || 'none'}`, { code: 'invalid' });
      if (model?.kind && model.kind !== 'chat') throw new HttpProblem(422, 'Unprocessable Content', `model '${model.id}' is of kind ${model.kind}, not a chat model`, { code: 'invalid' });
      await services.get(HUB).submit(session.id, { t: 'set_model', modelId: body.modelId });
      return { sessionId: session.id, modelId: body.modelId };
    },
  });
  router.add({
    method: 'GET', path: '/api/v2/sessions/:sessionId/context', scope: 'sessions:own', session: true,
    summary: 'How much of the model\'s window the conversation uses, and its compaction state',
    response: z.object({
      messages: z.number().int(), tokens: z.number().int(), budget: z.number().int().nullable(), triggerPercent: z.number(),
      compactions: z.number().int(), keptFromSeq: z.number().int(), summaryMessageId: z.string().nullable(), summary: z.string(),
    }),
    description: '`tokens` estimates the conversation part of a request (without the system prompt and tool list), corrected by what the provider has reported for this model; `budget` is the input the model may take.',
    handler: async ({ session }) => {
      const context = services.get(CONTEXT);
      const spec = services.get(AGENTS).get(session.agent);
      const state = await store().contextState(session.id);
      const window = await context.window(session, undefined, state);
      const settings = compactionSettings(services.get(CONFIG).get('compaction'), session, spec);
      return {
        messages: window.length, tokens: Math.round(context.estimate(window) * context.ratioFor(modelFor(session, spec).model)),
        budget: context.budgetFor(modelFor(session, spec).model) ?? null, triggerPercent: Math.round(settings.triggerPct * 100),
        compactions: state.compactions, keptFromSeq: state.keptFromSeq, summaryMessageId: state.summaryMessageId ?? null, summary: state.summary,
      };
    },
  });
  router.add({
    method: 'GET', path: '/api/v2/sessions/:sessionId/messages', scope: 'sessions:own', session: true,
    query: Paging.extend({ after: z.coerce.number().int().min(0).optional() }), summary: 'Stored messages: the latest `limit`, or those after sequence number `after`', response: Messages,
    handler: async ({ session, query }) => {
      const messages = query.after === undefined ? await store().recentMessages(session.id, query.limit) : await store().loadMessages(session.id, { fromSeq: query.after + 1, limit: query.limit });
      return { messages };
    },
  });
  router.add({
    method: 'GET', path: '/api/v2/sessions/:sessionId/events', scope: 'sessions:own', session: true,
    query: z.object({ since: z.coerce.number().int().min(0).default(0), limit: z.coerce.number().int().min(1).max(1000).default(1000) }),
    summary: 'Stored events after sequence number `since` (for catching up)', response: z.object({ events: z.array(EventEnvelope), truncated: z.boolean(), lastSeq: z.number().int() }),
    handler: ({ session, query }) => store().eventsSince(session.id, query.since, query.limit),
  });

  router.add({
    method: 'GET', path: '/api/v2/sessions/:sessionId/stream', scope: 'sessions:own', session: true, produces: 'text/event-stream',
    query: z.object({ since: z.coerce.number().int().min(0).optional() }),
    summary: "The conversation's events as Server-Sent Events (for clients that cannot use the WebSocket)",
    description: 'Each event is `event: <type>` with the event as JSON in `data`; stored events carry `id: <seq>`. Reconnecting with `Last-Event-ID` (or `?since=`) replays what was missed, without repeats. Without either, only new events are sent. A comment line keeps the connection alive every 15 s.',
    handler: async ({ session, query, req, reply, principal, clientHost }) => {
      const store = services.get(CONVERSATIONS);
      const header = Number(req.headers['last-event-id']);
      let lastSeq = Number.isInteger(header) && header >= 0 ? header : (query.since ?? (await store.eventsSince(session.id, Number.MAX_SAFE_INTEGER, 1)).lastSeq);
      const raw = reply.raw;
      for (const [k, v] of Object.entries(reply.getHeaders())) if (v !== undefined) raw.setHeader(k, v as string);
      reply.hijack();
      raw.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
      const write = (e: EngineEvent) => {
        if (e.seq > 0) {
          if (e.seq <= lastSeq) return;
          lastSeq = e.seq;
        }
        raw.write(`${e.seq > 0 ? `id: ${e.seq}\n` : ''}event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
      };
      // Live events wait while stored ones are replayed, so order is kept.
      let holding: EngineEvent[] | undefined = [];
      const stop = services.get(EVENT_BUS).subscribe(session.id, (e) => (holding ? holding.push(e) : write(e)));
      for (let cursor = lastSeq; ;) {
        const page = await store.eventsSince(session.id, cursor, 1000);
        for (const e of page.events) write(e as EngineEvent);
        const last = page.events.at(-1);
        if (!last || page.events.length < 1000) break;
        cursor = last.seq;
      }
      for (const e of holding) write(e);
      holding = undefined;
      const keepAlive = setInterval(() => raw.write(': keep-alive\n\n'), 15_000);
      keepAlive.unref();
      const leave = services.tryGet(PRESENCE)?.attach(session.id, newId('sse'), 'sse');
      const forget = services.tryGet(LIVE_CONNECTIONS)?.add({ context: httpContext(req.headers, clientHost), principalId: principal.id, close: () => raw.end(),
        // Told before the end, so a client can tell a shutdown from a dropped line.
        shutdown: () => raw.end(`event: server_shutdown\ndata: ${JSON.stringify({ reason: 'server is stopping' })}\n\n`),
      });
      raw.on('close', () => {
        clearInterval(keepAlive);
        stop();
        leave?.();
        forget?.();
      });
    },
  });
  router.add({
    method: 'GET', path: '/api/v2/approvals', scope: 'approvals:resolve', query: z.object({ sessionId: z.string().optional() }), summary: 'Tool calls waiting for your approval',
    response: z.object({ approvals: z.array(Approval) }),
    handler: async ({ principal, query }) => ({ approvals: (await services.get(APPROVALS).list(principal, query.sessionId)).map(approvalView(services)) }),
  });
  router.add({
    method: 'POST', path: '/api/v2/approvals/:approvalId', scope: 'approvals:resolve',
    body: z.object({ decision: z.enum(['approve_once', 'approve_session', 'deny']) }), summary: 'Approve or deny a tool call', errors: [404, 409],
    response: z.object({ approvalId: z.string(), decision: z.string() }),
    handler: async ({ principal, params, body }) => {
      if (!params.approvalId) throw notFound();
      await translate(() => services.get(APPROVALS).resolve(params.approvalId as string, body.decision, principal));
      return { approvalId: params.approvalId, decision: body.decision };
    },
  });
};
