import { z } from 'zod';
import type { ServiceContainer } from '@oneagento/kernel';
import { HttpProblem } from '@oneagento/server';
import type { RouteModule } from '@oneagento/server';
import { MAX_URL_CHARS } from '@oneagento/contracts';
import { CodeError, MAX_CODE_CHARS } from './codes.ts';
import { HeldError } from './conversations.ts';
import { HandshakeError } from './network.ts';
import { RtcError, RtcUnavailable } from './webrtc.ts';
import { P2P_CONVERSATIONS, P2P_NETWORK, P2P_STORE } from './services.ts';

const TITLES: Record<number, string> = { 400: 'Bad Request', 404: 'Not Found', 409: 'Conflict', 429: 'Too Many Requests', 502: 'Bad Gateway', 503: 'Service Unavailable', 504: 'Gateway Timeout' };
const iso = (ms: number) => new Date(ms).toISOString();

/** A handshake failure as problem+json; its `detail` is what Python peers read. */
async function answer<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    if (err instanceof HandshakeError || err instanceof HeldError) throw new HttpProblem(err.status, TITLES[err.status] ?? 'Error', err.message);
    // NET-705/707/708: a bad code is 400, WebRTC missing or off 503, a connection that did not open 504.
    if (err instanceof CodeError) throw new HttpProblem(400, 'Bad Request', err.message);
    if (err instanceof RtcUnavailable) throw new HttpProblem(503, 'Service Unavailable', err.message);
    if (err instanceof RtcError) throw new HttpProblem(504, 'Gateway Timeout', err.message);
    throw err;
  }
}

const Body = z.record(z.string(), z.unknown());
const Status = z.object({ status: z.string(), request_id: z.string() });
// role, status and is_self_assigned are Python's row fields, which the web app reads (its Accept button needs role).
const PendingOut = z.object({
  request_id: z.string(), role: z.literal('inbound'), status: z.literal('pending'), peer_id: z.string(), peer_url: z.string(), is_self_assigned: z.boolean(),
  signed: z.boolean(), encrypted: z.boolean(), created_at: z.string(), expires_at: z.string(),
});
const TransportOut = z.enum(['ws-e2e', 'ws', 'webrtc']);
const PeerOut = z.object({
  peer_id: z.string(), session_id: z.string().nullable(), url: z.string(), transport: TransportOut, encrypted: z.boolean(), safety_number: z.string().nullable(), initiator: z.boolean(), connected_at: z.string(),
});

/**
 * Spec 11 §4.11 (API-160…167), Python's paths. Request, accept, self and the socket are peer-facing
 * and stay only there. Operator routes are served under /api/v2/network too, so a new client needs
 * no v1 path (11 D24).
 */
export function p2pRoutes(): RouteModule {
  return (paths, services: ServiceContainer) => {
    const router: Pick<typeof paths, 'add'> = {
      add(route) {
        paths.add(route);
        if (route.scope === 'network:manage') paths.add({ ...route, path: route.path.replace('/api/v1/', '/api/v2/') });
      },
    };
    const net = () => {
      if (!services.has(P2P_NETWORK)) throw new HttpProblem(503, 'Service Unavailable', 'P2P is not available');
      return services.get(P2P_NETWORK);
    };

    router.add({
      method: 'POST', path: '/api/v1/network/request', surface: 'public', public: 'other agents ask to connect; the request is signed and checked here',
      summary: 'Ask this agent for a P2P connection (step 1 of the handshake)', body: Body, response: Status, errors: [409, 429, 503],
      handler: (ctx) => answer(() => net().receiveRequest(ctx.body, ctx.clientHost)),
    });
    router.add({
      method: 'POST', path: '/api/v1/network/accept', surface: 'public', public: 'the agent this one asked answers; matched by the request secret and signature',
      summary: "The other agent accepts this agent's P2P request (step 2)", body: Body, response: z.object({ status: z.literal('ok') }), errors: [409, 503],
      handler: (ctx) => answer(() => net().receiveAccept(ctx.body)),
    });
    router.add({
      method: 'GET', path: '/api/v1/network/self', surface: 'public', public: "what other agents need to connect: this agent's id and public address",
      summary: "This agent's P2P identity and address", response: z.object({ network_enabled: z.boolean(), agent_id: z.string().nullable(), public_url: z.string().nullable(), transport: z.string(), e2e: z.boolean(), webrtc: z.boolean() }),
      handler: () => (services.has(P2P_NETWORK) ? services.get(P2P_NETWORK).self() : { network_enabled: false, agent_id: null, public_url: null, transport: 'ws', e2e: true, webrtc: false }),
    });

    router.add({
      method: 'GET', path: '/api/v1/network/pending', scope: 'network:manage', summary: 'P2P connection requests waiting for approval', errors: [503],
      response: z.object({ pending: z.array(PendingOut) }),
      handler: async () => {
        net();
        const rows = await services.get(P2P_STORE).waiting();
        return { pending: rows.map((r) => ({ request_id: r.requestId, role: 'inbound' as const, status: 'pending' as const, is_self_assigned: !r.pubkey, peer_id: r.peerId, peer_url: r.peerUrl, signed: Boolean(r.pubkey), encrypted: net().pendingEncrypted(r), created_at: iso(r.createdAt), expires_at: iso(r.expiresAt) })) };
      },
    });
    router.add({
      method: 'POST', path: '/api/v1/network/pending/:requestId/accept', scope: 'network:manage', summary: 'Accept a P2P connection request', errors: [502, 503],
      response: z.object({ request_id: z.string(), peer_id: z.string(), transport: TransportOut }),
      handler: (ctx) => answer(() => net().approve(ctx.params.requestId ?? '')),
    });
    router.add({
      method: 'POST', path: '/api/v1/network/pending/:requestId/reject', scope: 'network:manage', summary: 'Reject a P2P connection request', errors: [503],
      response: z.object({ status: z.literal('rejected') }),
      handler: (ctx) => answer(() => net().reject(ctx.params.requestId ?? '')),
    });
    router.add({
      method: 'POST', path: '/api/v1/network/connect', scope: 'network:manage', summary: 'Connect to another agent over P2P (waits for it to accept)', errors: [502, 503],
      body: z.object({ url: z.string().min(1).max(MAX_URL_CHARS), wait_seconds: z.number().int().min(1).max(3600).optional() }),
      response: z.object({ status: z.literal('connected'), peer_id: z.string(), encrypted: z.boolean(), safety_number: z.string().nullable() }),
      handler: (ctx) => answer(async () => {
        const peer = await net().connect(ctx.body.url, ctx.body.wait_seconds ? { timeoutMs: ctx.body.wait_seconds * 1000 } : {});
        return { status: 'connected' as const, peer_id: peer.peerId, encrypted: peer.encrypted, safety_number: peer.safetyNumber };
      }),
    });
    router.add({
      method: 'GET', path: '/api/v1/network/peers', scope: 'network:manage', summary: 'Connected P2P peers', errors: [503],
      response: z.object({ peers: z.array(PeerOut) }),
      // session_id: the peer's conversation, once there is one.
      handler: () => ({ peers: net().peers().map((p) => ({ ...p, session_id: services.tryGet(P2P_CONVERSATIONS)?.conversationOf(p.peer_id) ?? null, connected_at: iso(p.connected_at) })) }),
    });
    const HeldOut = z.object({
      held_id: z.string(), peer_id: z.string(), session_id: z.string().nullable(), kind: z.enum(['reply', 'task']), text: z.string(), args: z.unknown().optional(), created_at: z.string(),
    });
    const conv = () => {
      if (!services.has(P2P_CONVERSATIONS)) throw new HttpProblem(503, 'Service Unavailable', 'P2P is not available');
      return services.get(P2P_CONVERSATIONS);
    };
    router.add({
      method: 'GET', path: '/api/v1/network/held', scope: 'network:manage', errors: [503],
      summary: 'What P2P conversations are holding for the operator: replies over the auto-reply limit (whole) and task requests',
      response: z.object({ held: z.array(HeldOut) }),
      handler: async () => {
        conv();
        const rows = await services.get(P2P_STORE).held();
        return { held: rows.map((h) => ({ held_id: h.heldId, peer_id: h.peerId, session_id: h.sessionId, kind: h.kind, text: h.text, ...(h.kind === 'task' ? { args: h.args ?? {} } : {}), created_at: iso(h.createdAt) })) };
      },
    });
    router.add({
      method: 'POST', path: '/api/v1/network/held/:heldId/send', scope: 'network:manage', errors: [409, 503],
      summary: 'Let a held item through: a reply is sent whole (always: no limit for that peer until restart); a task request goes to the agent as a system event',
      body: z.object({ always: z.boolean().optional() }).default({}),
      response: z.object({ held_id: z.string(), peer_id: z.string(), outcome: z.enum(['sent', 'started']) }),
      handler: (ctx) => answer(async () => {
        const r = await conv().release(ctx.params.heldId ?? '', { always: ctx.body.always === true });
        return { held_id: r.held.heldId, peer_id: r.held.peerId, outcome: r.outcome };
      }),
    });
    router.add({
      method: 'DELETE', path: '/api/v1/network/held/:heldId', scope: 'network:manage', errors: [503],
      summary: 'Drop a held reply or task request', response: z.object({ held_id: z.string(), status: z.literal('dropped') }),
      handler: async (ctx) => {
        const id = ctx.params.heldId ?? '';
        if (!(await conv().drop(id))) throw new HttpProblem(404, 'Not Found', 'No held item with that id.');
        return { held_id: id, status: 'dropped' as const };
      },
    });

    router.add({
      method: 'DELETE', path: '/api/v1/network/peers/:peerId', scope: 'network:manage', errors: [503],
      summary: 'Close the connection to a P2P peer (this side does not redial; a known contact may reconnect)',
      response: z.object({ peer_id: z.string(), status: z.literal('disconnected') }),
      handler: (ctx) => {
        const peerId = ctx.params.peerId ?? '';
        if (!net().disconnect(peerId)) throw new HttpProblem(404, 'Not Found', 'That peer is not connected.');
        return { peer_id: peerId, status: 'disconnected' as const };
      },
    });

    // NET-705/707/708/713: WebRTC by pasted codes, when the plugin @oneagento/network-webrtc is installed (ADR 0027).
    router.add({
      method: 'POST', path: '/api/v1/network/webrtc/invite', scope: 'network:manage', errors: [502, 503],
      summary: 'Make a WebRTC invite: a connection code for another agent\'s operator to answer (valid 10 minutes)',
      response: z.object({ invite_code: z.string(), request_id: z.string() }),
      handler: () => answer(async () => {
        try {
          return await net().webrtc.createInvite();
        } catch (err) {
          if (err instanceof RtcUnavailable || err instanceof HttpProblem) throw err;
          throw new HttpProblem(502, 'Bad Gateway', `Could not create the invite: ${err instanceof Error ? err.message : String(err)}`);
        }
      }),
    });
    router.add({
      method: 'POST', path: '/api/v1/network/webrtc/accept', scope: 'network:manage', errors: [502, 503],
      summary: "Answer another agent's WebRTC invite; the answer code goes back to its operator",
      body: z.object({ invite_code: z.string().min(1).max(MAX_CODE_CHARS) }), response: z.object({ answer_code: z.string(), peer_id: z.string() }),
      handler: (ctx) => answer(() => net().webrtc.acceptInvite(ctx.body.invite_code)),
    });
    router.add({
      method: 'POST', path: '/api/v1/network/webrtc/complete', scope: 'network:manage', errors: [502, 503, 504],
      summary: 'Finish a WebRTC connection with the answer code to one of this agent\'s invites (waits for it to open)',
      body: z.object({ answer_code: z.string().min(1).max(MAX_CODE_CHARS) }), response: z.object({ status: z.literal('connected'), peer_id: z.string(), safety_number: z.string().nullable() }),
      handler: (ctx) => answer(async () => {
        const peer = await net().webrtc.complete(ctx.body.answer_code, { url: 'webrtc' });
        return { status: 'connected' as const, peer_id: peer.peerId, safety_number: peer.safetyNumber };
      }),
    });
    router.add({
      method: 'GET', path: '/api/v1/network/webrtc/pending', scope: 'network:manage', errors: [503],
      // role, status and peer_url are Python's row fields (NET-713); the nonce is never listed.
      summary: "This agent's WebRTC invites still waiting for an answer code",
      response: z.object({ pending: z.array(z.object({ request_id: z.string(), role: z.literal('outbound'), status: z.literal('pending'), peer_url: z.literal('webrtc'), created_at: z.string(), expires_at: z.string() })) }),
      handler: async () => {
        net();
        return { pending: (await services.get(P2P_STORE).invites()).map((r) => ({ request_id: r.requestId, role: 'outbound' as const, status: 'pending' as const, peer_url: 'webrtc' as const, created_at: iso(r.createdAt), expires_at: iso(r.expiresAt) })) };
      },
    });

    router.add({
      method: 'DELETE', path: '/api/v1/network/contacts/:peerId', scope: 'network:manage', errors: [503],
      summary: 'Forget a P2P contact: disconnect it; it must ask (and be accepted) again to reconnect',
      response: z.object({ peer_id: z.string(), status: z.literal('forgotten') }),
      handler: async (ctx) => {
        const peerId = ctx.params.peerId ?? '';
        const connected = net().disconnect(peerId);
        const known = await services.get(P2P_STORE).forget(peerId);
        if (!connected && !known) throw new HttpProblem(404, 'Not Found', 'That agent is not a contact.');
        conv().forget(peerId);
        return { peer_id: peerId, status: 'forgotten' as const };
      },
    });
  };
}
