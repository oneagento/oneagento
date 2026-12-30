import { z } from 'zod';
import { hasScope } from '@oneagento/contracts';
import type { Session } from '@oneagento/contracts';
import { CONFIG } from '@oneagento/config';
import { APPROVALS, CONTEXT, ENGINE, HUB, INGRESS } from '@oneagento/engine';
import { sessionTools } from '../routes/tools.ts';
import { CONVERSATIONS, MEDIA, PENDING_CALLS } from '@oneagento/store';
import { MEDIA_LINKS } from '../media.ts';
import { HttpProblem, notFound } from '../http.ts';
import type { RouteModule } from '../http.ts';
import { mintVisitor } from '../routes/admin.ts';
import { exchangeCode, mintCode, pairingOrFail, revokeDevice } from '../routes/pairing.ts';
import { deleteConversation, shown, translate } from '../routes/sessions.ts';
import { WEB_SURFACE, modelOf, toolNames } from './state.ts';
import type { CompatState } from './state.ts';
import { pageNewestFirst, toV1History } from './translate.ts';

const iso = (ms: number) => new Date(ms).toISOString();
const DECISIONS = { accept_once: 'approve_once', accept_session: 'approve_session', deny: 'deny', custom: 'deny' } as const;
const ROLES = ['human', 'ai', 'tool_call', 'tool_result', 'system', 'summary'] as const;

/**
 * The routes `agento-webui` and `agento-mobile` call today (decision D-API-COMPAT), mapped
 * onto the v2 services with the same scopes and ownership checks. Error bodies are problem
 * documents, whose `detail` field is what these apps already read.
 */
export function compatRoutes(state: CompatState): RouteModule {
  return (router, services) => {
    const store = () => services.get(CONVERSATIONS);

    /**
     * `POST /engine/send` (API-050): a message to the conversation a channel id names, the
     * same names the v1 socket uses, so a script can talk into a tab's conversation and the
     * tab shows the reply. Answers at once; the turn runs on. Channel names are per user, so
     * another user's channel is never reached (the old 403 cannot happen). `user_id` acts for
     * another user only with `sessions:all`.
     */
    router.add({
      method: 'POST', path: '/engine/send', scope: 'chat:send',
      body: z.object({ channel_id: z.string().min(1).max(200), message: z.string().min(1), user_id: z.string().optional() }),
      handler: async ({ principal, body }) => {
        const actingAs = body.user_id && body.user_id !== principal.userId && hasScope(principal, 'sessions:all') ? { ...principal, userId: body.user_id } : principal;
        let session = await store().boundSession(WEB_SURFACE, actingAs.userId, body.channel_id);
        if (!session || session.state === 'closed') {
          const text = body.message.trim();
          session = await translate(() => services.get(INGRESS).open(actingAs, { title: text.length > 80 ? `${text.slice(0, 79)}…` : text }));
          await store().bindSession(WEB_SURFACE, actingAs.userId, body.channel_id, session.id);
        }
        const target = session;
        const receipt = await translate(() => services.get(ENGINE).send({ surface: 'api', principal: actingAs, target: { sessionId: target.id }, content: [{ type: 'text', text: body.message }] }));
        return { msg_id: receipt.messageId, session_id: receipt.sessionId };
      },
    });

    const channelOf = async (s: Session) => (await store().bindings(WEB_SURFACE, s.ownerUserId)).find((b) => b.session.id === s.id)?.key ?? '';

    const sessionRows = async (sessions: Session[]) => {
      const usage = await store().usageTotals(sessions.map((s) => s.id));
      const live = new Set(state.liveSessions());
      const channels = new Map<string, string>();
      for (const owner of new Set(sessions.map((s) => s.ownerUserId))) for (const b of await store().bindings(WEB_SURFACE, owner)) channels.set(b.session.id, b.key);
      return sessions.map((s) => {
        const u = usage.get(s.id);
        const model = modelOf(services, s);
        return {
          session_id: s.id, channel_id: channels.get(s.id) ?? '', user_id: s.ownerUserId, created_at: iso(s.createdAt), last_active: iso(s.lastActiveAt),
          purpose: s.title ?? '', is_live: live.has(s.id) || services.get(HUB).isBusy(s.id), model_id: model, state: s.state,
          token_usage: u ? { [model ?? 'unknown']: { input_tokens: u.inputTokens, output_tokens: u.outputTokens, total_tokens: u.inputTokens + u.outputTokens } } : {},
        };
      });
    };

    // ── health-adjacent and catalogue ──
    router.add({
      method: 'GET', path: '/engine/channels', scope: 'config:read',
      handler: () => ({ active_connections: state.liveSessions() }),
    });
    router.add({
      method: 'POST', path: '/api/v1/auth/visitor', public: 'v1 alias of /api/v2/auth/visitor',
      handler: async ({ clientHost }) => {
        const t = await mintVisitor(services, clientHost);
        return { token: t.token, visitor_id: t.visitorId, expires_at: iso(t.expiresAt) };
      },
    });

    // ── device pairing ──
    const iso2 = (ms: number | null) => (ms === null ? null : iso(ms));
    router.add({
      method: 'POST', path: '/api/v1/pairing/codes', scope: 'pairing:manage', body: z.object({ grant_admin: z.boolean().default(false), user_id: z.string().max(128).default('') }),
      handler: async ({ principal, body }) => {
        const c = await mintCode(services, principal, { grantAdmin: body.grant_admin, userId: body.user_id || undefined });
        return { code: c.code, expires_at: iso(c.expiresAt), grant_admin: c.grantAdmin };
      },
    });
    router.add({
      method: 'POST', path: '/api/v1/pairing/exchange', public: 'v1 alias of /api/v2/pairing/exchange', body: z.object({ code: z.string().min(1).max(20), device_name: z.string().max(100).default('') }),
      handler: async ({ body, clientHost }) => {
        const d = await exchangeCode(services, clientHost, body.code, body.device_name);
        return { device_id: d.deviceId, device_name: d.deviceName, device_token: d.token, is_admin: d.isAdmin };
      },
    });
    router.add({
      method: 'GET', path: '/api/v1/pairing/devices', scope: 'pairing:manage',
      handler: async () => ({
        devices: (await pairingOrFail(services).list()).map((d) => ({ device_id: d.deviceId, device_name: d.deviceName, created_at: iso(d.createdAt), last_seen_at: iso2(d.lastSeenAt), revoked: d.revokedAt !== null, is_admin: d.isAdmin })),
      }),
    });
    router.add({
      method: 'POST', path: '/api/v1/pairing/devices/:id/revoke', scope: 'pairing:manage',
      handler: async ({ principal, params }) => {
        await revokeDevice(services, principal, params.id ?? '');
        return { status: 'revoked' };
      },
    });

    // ── live conversations ──
    router.add({
      method: 'GET', path: '/engine/sessions', scope: 'sessions:own', summary: 'v1: conversations open in a web tab',
      handler: async ({ principal }) => {
        const ids = state.liveSessions();
        if (hasScope(principal, 'sessions:all')) return { sessions: ids };
        const mine = await Promise.all(ids.map(async (id) => ((await store().getOwnedSession(id, principal.userId)) ? id : undefined)));
        return { sessions: mine.filter(Boolean) };
      },
    });
    router.add({
      method: 'GET', path: '/engine/sessions/:sessionId', scope: 'sessions:own', session: true,
      handler: async ({ session, principal }) => ({
        session_id: session.id, channel_id: await channelOf(session), user_id: session.ownerUserId, ready: true,
        message_count: await store().messageCount(session.id), model_id: modelOf(services, session), tools: toolNames(services, principal, session.agent),
      }),
    });
    router.add({
      method: 'POST', path: '/engine/sessions/:sessionId/model', scope: 'sessions:own', session: true, body: z.object({ model_id: z.string().nullable() }),
      handler: async ({ session, body }) => {
        const models = services.get(CONFIG).get<{ id: string }[] | undefined>('models') ?? [];
        if (body.model_id && !models.some((m) => m.id === body.model_id)) throw new HttpProblem(422, 'Unprocessable Content', `no model '${body.model_id}' is registered`, { code: 'invalid' });
        await services.get(HUB).submit(session.id, { t: 'set_model', modelId: body.model_id });
        return { ok: true, session_id: session.id, model_id: body.model_id };
      },
    });
    router.add({
      method: 'POST', path: '/engine/sessions/:sessionId/shutdown', scope: 'sessions:own', session: true,
      handler: async ({ session }) => {
        await services.get(HUB).requestCancel(session.id);
        return { detail: 'Stopped; the conversation and its history are kept.' };
      },
    });
    router.add({
      method: 'POST', path: '/engine/sessions/:sessionId/rebuild', scope: 'sessions:own', session: true,
      summary: 'v1: nothing to rebuild — every model call already uses the current settings',
      handler: ({ session, principal }) => ({ ok: true, session_id: session.id, ready: true, tools: toolNames(services, principal, session.agent) }),
    });
    router.add({
      method: 'POST', path: '/engine/sessions/:sessionId/summarize', scope: 'sessions:own', session: true,
      handler: async ({ session, principal }) => {
        const r = await services.get(HUB).compact(session.id, undefined, principal);
        if (r.status !== 'completed') return { ok: false, status: r.status, reason: r.status === 'noop' && !r.reason ? 'Nothing to summarize yet.' : (r.reason ?? 'Nothing to summarize yet.') };
        const window = await services.get(CONTEXT).window(session, undefined);
        return { ok: true, status: 'completed', compressed: r.messagesRemoved ?? 0, window_size: window.length, tokens_before: r.tokensBefore, tokens_after: r.tokensAfter };
      },
    });
    router.add({
      method: 'GET', path: '/engine/sessions/:sessionId/tools', scope: 'sessions:own', session: true,
      handler: ({ session }) => ({
        ok: true, session_id: session.id,
        tools: sessionTools(services, session).map((t) => ({ ...t, requires_approval: t.permission === 'approval_required', always_allowed: false })),
      }),
    });

    // ── stored history ──
    router.add({
      method: 'GET', path: '/engine/db/sessions', scope: 'sessions:own',
      query: z.object({ page: z.coerce.number().int().min(1).default(1), page_size: z.coerce.number().int().min(1).max(100).default(30), user_id: z.string().optional() }),
      handler: async ({ principal, query }) => {
        // Only an operator may look at someone else's conversations.
        const owner = query.user_id && hasScope(principal, 'sessions:all') ? query.user_id : principal.userId;
        const total = await store().countSessions({ ownerUserId: owner });
        const sessions = await store().listSessions({ ownerUserId: owner, limit: query.page_size, offset: (query.page - 1) * query.page_size });
        return { sessions: await sessionRows(sessions), total, page: query.page, pages: Math.max(1, Math.ceil(total / query.page_size)) };
      },
    });
    router.add({
      method: 'GET', path: '/engine/db/sessions/:sessionId', scope: 'sessions:own', session: true,
      handler: async ({ session }) => (await sessionRows([session]))[0],
    });
    router.add({
      method: 'DELETE', path: '/engine/db/sessions/:sessionId', scope: 'sessions:own', session: true,
      handler: async ({ session }) => {
        await deleteConversation(services, session);
        return { detail: `Session '${session.id}' deleted.` };
      },
    });
    router.add({
      method: 'GET', path: '/engine/db/sessions/:sessionId/messages', scope: 'sessions:own', session: true,
      query: z.object({ page: z.coerce.number().int().min(1).default(1), page_size: z.coerce.number().int().min(1).max(200).default(50), roles: z.string().default('human,ai') }),
      handler: async ({ session, query }) => {
        const wanted = query.roles === 'all' ? new Set<string>(ROLES) : new Set(query.roles.split(',').map((r) => r.trim()));
        const rows = toV1History(await store().loadMessages(session.id, { limit: 100_000 }), await channelOf(session)).filter((r) => wanted.has(r.role));
        const page = pageNewestFirst(rows, query.page, query.page_size);
        return { session_id: session.id, messages: page.items, total: page.total, page: page.page, pages: page.pages };
      },
    });
    router.add({
      method: 'GET', path: '/engine/db/sessions/:sessionId/media', scope: 'sessions:own', session: true,
      handler: async ({ session }) => {
        const links = services.get(MEDIA_LINKS);
        const items = services.has(MEDIA) ? await services.get(MEDIA).forSession(session.id, session.ownerUserId) : [];
        // Same reply grouping as the history view, so files land on the answer they belong to.
        const turns = new Map<string, string>();
        toV1History(await store().loadMessages(session.id, { limit: 100_000 }), '', turns);
        return {
          session_id: session.id,
          media: items.map((m) => ({
            media_id: m.id, kind: m.kind === 'video' ? 'file' : m.kind, mime_type: m.mime, filename: m.filename, size_bytes: m.size, turn_id: m.turnId ? (turns.get(m.turnId) ?? m.turnId) : null,
            created_at: iso(m.createdAt), url: links.url(m.id),
          })),
        };
      },
    });

    // ── approvals ──
    router.add({
      method: 'GET', path: '/sessions/:sessionId/approvals', scope: 'approvals:resolve', orScope: 'connections:own', session: true,
      handler: async ({ principal, session }) => ({
        pending: (await services.get(APPROVALS).list(principal, session.id)).map((p) => ({ approval_id: p.ref, tool_name: p.tool, args: shown(services, p.args ?? p.preview ?? {}), created_at: iso(p.createdAt), ...(p.account ? { own: true } : {}), ...(p.account?.connect !== undefined ? { connect: { service: p.account.service, title: p.account.connect } } : {}) })),
      }),
    });
    router.add({
      method: 'POST', path: '/sessions/:sessionId/approvals/:approvalId', scope: 'approvals:resolve', orScope: 'connections:own', session: true,
      body: z.object({ decision: z.enum(['accept_once', 'accept_session', 'deny', 'custom']), custom_text: z.string().max(4000).nullish() }),
      handler: async ({ principal, session, params, body }) => {
        if (body.decision === 'custom' && !body.custom_text?.trim()) throw new HttpProblem(422, 'Unprocessable Content', "a 'custom' decision needs custom_text", { code: 'invalid' });
        const approvals = services.get(APPROVALS);
        const id = params.approvalId ?? '';
        // A request from another conversation looks the same as one that does not exist.
        const call = await services.get(PENDING_CALLS).byRef(id);
        if (!call || call.kind !== 'approval' || call.sessionId !== session.id) throw notFound('no such approval request in this session');
        await translate(() => approvals.resolve(id, DECISIONS[body.decision], principal, body.decision === 'custom' ? body.custom_text?.trim() : undefined));
        return { ok: true, approval_id: id, decision: body.decision };
      },
    });
  };
}

