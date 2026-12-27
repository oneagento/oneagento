import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { isIP } from 'node:net';
import type { LookupFunction } from 'node:net';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import type { ConfigService } from '@oneagento/config';
import type { Logger } from '@oneagento/kernel';
import { ReplayCache, acceptMessage, checkSigned, requestMessage, safetyNumber } from '@oneagento/network';
import type { AgentIdentity, TeamDirectory } from '@oneagento/network';
import { EgressGuard } from '@oneagento/tools-core';
import { allowHosts, p2pSettings, publicUrl } from './config.ts';
import type { P2pSettings } from './config.ts';
import { E2eChannel, E2eError, Ephemeral, e2eAcceptMessage, e2eRequestMessage, offerVerifies, parseOffer, sessionKeys } from './e2e.ts';
import type { E2eOffer, SessionKeys } from './e2e.ts';
import { CodeError, MAX_CODE_CHARS, decodeCode } from './codes.ts';
import { MAX_FRAME_BYTES, Peer, WsLink } from './peer.ts';
import type { Link, PeerFrame, Transport } from './peer.ts';
import type { RtcProvider } from './rtc.ts';
import { secretHash } from './store.ts';
import type { P2pStore } from './store.ts';
import { PeerUrlError, SELF_CONNECT_ID_MESSAGE, SELF_CONNECT_URL_MESSAGE, checkPeerUrl, sameEndpoint, trimUrl } from './urls.ts';
import { RtcError, WebRtc } from './webrtc.ts';

/** A handshake failure with the HTTP status the route answers. */
export class HandshakeError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'HandshakeError';
    this.status = status;
  }
}

export const WS_PREFIX = '/api/v1/network/ws/';
const HANDSHAKE_TTL_MS = 5 * 60_000;
const POST_TIMEOUT_MS = 15_000;
/** NET-607: frames per peer per minute. */
const FRAMES_PER_MINUTE = 30;
const P2P_OFF = 'P2P is off on this agent (network.p2p.enabled).';

/** What an accepted request leaves for the initiator's socket (NET-518), in memory only. */
interface Accepted {
  requestId: string;
  token: string;
  keys?: SessionKeys;
  pubkey: string | null;
  url: string;
  expiresAt: number;
}

interface AcceptResult {
  receiverId: string;
  pubkey: string | null;
  serverSecret?: string;
  offer?: E2eOffer;
  /** A WebRTC answer to the offer this side's request carried. */
  webrtcAnswer?: string;
  signedAt: number;
}

interface Waiter {
  url: string;
  /** The initiator's offered E2E key, which the receiver's signature covers. */
  offerKey: string;
  expectedPeerId?: string;
  /** The request carried a WebRTC offer, so a WebRTC answer may come back. */
  sentOffer: boolean;
  done: boolean;
  resolve(r: AcceptResult): void;
  reject(e: Error): void;
}

export interface PeerView {
  peer_id: string;
  url: string;
  transport: Transport;
  encrypted: boolean;
  safety_number: string | null;
  initiator: boolean;
  connected_at: number;
}

export interface P2pNetworkOptions {
  config: () => ConfigService;
  identity: () => AgentIdentity;
  store: () => P2pStore;
  teams: () => TeamDirectory | undefined;
  logger: Logger;
  now: () => number;
  /** Waits before each socket dial after an accept (NET-517). Default 0, 1, 2, 4, 8, 16 s. */
  dialDelaysMs?: number[];
  /** Waits before each fresh handshake after a drop (D14). Default 1, 2, 4, 8, 16 s. */
  redialDelaysMs?: number[];
  /** WebRTC, when the plugin `@oneagento/network-webrtc` provides it (ADR 0027). */
  rtc?: () => RtcProvider | undefined;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms).unref());
const sameSecret = (a: string, b: string): boolean => timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());
const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Connects only to the checked addresses (D15), never resolving the name again. */
const pinnedLookup = (addresses: string[]): LookupFunction => (_host, options, cb) => {
  const all = addresses.map((address) => ({ address, family: isIP(address) }));
  if ((options as { all?: boolean }).all) (cb as unknown as (e: null, a: typeof all) => void)(null, all);
  else cb(null, all[0]?.address ?? '', all[0]?.family ?? 4);
};

/**
 * The P2P network (spec 14 §4.6/4.7, ADR 0019): the signed handshake with E2E keys, one
 * WebSocket per peer, reconnects by a fresh handshake, and the limits on strangers.
 */
export class P2pNetwork {
  private readonly o: P2pNetworkOptions;
  private readonly peerMap = new Map<string, Peer>();
  private readonly waiters = new Map<string, Waiter>();
  private readonly accepted = new Map<string, Accepted>();
  /** Client secrets of inbound requests waiting for a decision; the database holds only their hash (spec 09 D12). */
  private readonly inboundSecrets = new Map<string, { secret: string; expiresAt: number }>();
  /** Signed requests and accepts already taken: a replay inside the freshness window is refused. */
  private readonly replays = new ReplayCache();
  /** Peers this side is dialling right now, for glare (NET-510). */
  private readonly connecting = new Set<string>();
  private readonly hits = new Map<string, number[]>();
  private readonly frames = new Map<string, number[]>();
  private readonly frameListeners = new Set<(peer: Peer, frame: PeerFrame) => void>();
  private readonly requestListeners = new Set<(r: { requestId: string; peerId: string; peerUrl: string; encrypted: boolean }) => void>();
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 4 * MAX_FRAME_BYTES });
  private readonly background = new Set<Promise<unknown>>();
  private stopping = false;
  /** WebRTC links: offers, answers and pasted invites (spec 14 §4.8). */
  readonly webrtc: WebRtc;

  constructor(o: P2pNetworkOptions) {
    this.o = o;
    this.webrtc = new WebRtc({
      provider: () => o.rtc?.(), identity: () => o.identity(), store: () => o.store(), requireSigned: () => p2pSettings(o.config()).require_signed,
      now: () => o.now(), logger: o.logger,
      adopt: (a) => this.adopt(a.peerId, a.url, a.pubkey, a.link, undefined, a.initiator, a.safetyNumber),
    });
  }

  private get settings(): P2pSettings {
    return p2pSettings(this.o.config());
  }

  private get me(): AgentIdentity {
    return this.o.identity();
  }

  private nowSeconds(): number {
    return Math.floor(this.o.now() / 1000);
  }

  private track<T>(p: Promise<T>): void {
    const t = p.catch(() => undefined);
    this.background.add(t);
    void t.finally(() => this.background.delete(t));
  }

  /** NET-521 `self`: never fails. */
  self(): { network_enabled: boolean; agent_id: string | null; public_url: string | null; transport: string; e2e: boolean; webrtc: boolean } {
    const config = this.o.config();
    let agentId: string | null;
    try {
      agentId = this.me.agentId;
    } catch {
      agentId = null;
    }
    const webrtc = this.webrtc.status().enabled;
    return { network_enabled: p2pSettings(config).enabled, agent_id: agentId, public_url: publicUrl(config) || null, transport: webrtc ? 'both' : 'ws', e2e: true, webrtc };
  }

  peers(): PeerView[] {
    return [...this.peerMap.values()].flatMap((p) => (p.transport ? [{
      peer_id: p.peerId, url: p.url, transport: p.transport, encrypted: p.encrypted, safety_number: p.safetyNumber, initiator: p.initiator, connected_at: p.connectedAt,
    }] : []));
  }

  peer(peerId: string): Peer | undefined {
    const p = this.peerMap.get(peerId);
    return p?.transport ? p : undefined;
  }

  onFrame(fn: (peer: Peer, frame: PeerFrame) => void): () => void {
    this.frameListeners.add(fn);
    return () => this.frameListeners.delete(fn);
  }

  onRequest(fn: (r: { requestId: string; peerId: string; peerUrl: string; encrypted: boolean }) => void): () => void {
    this.requestListeners.add(fn);
    return () => this.requestListeners.delete(fn);
  }

  /** A frame from this agent (NET-615, D19: `sender_id` is our agent id). */
  send(peerId: string, type: string, payload: Record<string, unknown>): boolean {
    return this.peer(peerId)?.send({ type, sender_id: this.me.agentId, timestamp: new Date(this.o.now()).toISOString(), payload }) ?? false;
  }

  // ---- outbound (A) ----------------------------------------------------------------------

  /** NET-507/508/516/517: the whole handshake as initiator; resolves once the socket is up. */
  async connect(rawUrl: string, opts: { timeoutMs?: number; expectedPeerId?: string } = {}): Promise<Peer> {
    const s = this.settings;
    if (!s.enabled) throw new HandshakeError(400, P2P_OFF);
    const config = this.o.config();
    const own = publicUrl(config);
    const url = trimUrl(rawUrl);
    if (own && sameEndpoint(url, own)) throw new HandshakeError(400, SELF_CONNECT_URL_MESSAGE);
    if (!own) throw new HandshakeError(400, 'This agent has no public address yet: set network.p2p.public_url to an https address that reaches it (a tunnel or reverse proxy).');
    let target: { url: URL; addresses?: string[] };
    try {
      target = await checkPeerUrl(url, allowHosts(config));
    } catch (err) {
      throw new HandshakeError(400, message(err));
    }
    const me = this.me;
    if (opts.expectedPeerId) this.connecting.add(opts.expectedPeerId);
    const clientSecret = randomBytes(32).toString('base64url');
    const requestId = randomUUID().replace(/-/g, '');
    try {
      const signedAt = this.nowSeconds();
      const eph = new Ephemeral();
      const e2eMsg = (key: string) => e2eRequestMessage({ initiatorId: me.agentId, receiverUrl: url, clientSecret, key, signedAt });
      const offer = eph.offer(me, e2eMsg);
      // NET-507/706: a WebRTC offer rides along (nonce = the client secret); without one the WebSocket is used.
      let rtcOffer: string | undefined;
      if (this.webrtc.inHandshake()) {
        try {
          rtcOffer = await this.webrtc.offer(clientSecret, requestId);
        } catch (err) {
          this.o.logger.warn('Could not make a WebRTC offer; connecting over the WebSocket', { error: message(err) });
        }
      }
      await this.o.store().addPending({ requestId, role: 'outbound', peerId: opts.expectedPeerId ?? '', peerUrl: url, clientSecret, pubkey: null, e2e: null, address: null, ttlMs: HANDSHAKE_TTL_MS });
      const timeoutMs = opts.timeoutMs ?? 300_000;
      let timer: NodeJS.Timeout | undefined;
      const answered = new Promise<AcceptResult>((resolve, reject) => {
        this.waiters.set(clientSecret, { url, offerKey: offer.key, ...(opts.expectedPeerId ? { expectedPeerId: opts.expectedPeerId } : {}), sentOffer: Boolean(rtcOffer), done: false, resolve, reject });
        timer = setTimeout(() => reject(new HandshakeError(400, `Timed out after ${Math.round(timeoutMs / 1000)}s waiting for ${url} to accept the connection request.`)), timeoutMs);
        timer.unref();
      });
      answered.catch(() => undefined);
      try {
        await this.post(url, '/api/v1/network/request', {
          initiator_url: own, initiator_id: me.agentId, is_self_assigned: true, client_secret: clientSecret, initiator_pubkey: me.pubkey, signed_at: signedAt,
          signature: me.sign(requestMessage({ initiatorId: me.agentId, initiatorUrl: own, receiverUrl: url, clientSecret, webrtcOffer: rtcOffer, signedAt })), e2e: offer,
          ...(rtcOffer ? { webrtc_offer: rtcOffer } : {}),
        });
        const acc = await answered;
        let keys: SessionKeys | undefined;
        if (acc.offer) {
          keys = sessionKeys(eph.agree(acc.offer.key), {
            requestMessage: e2eMsg(offer.key), initiatorKey: offer.key,
            acceptMessage: e2eAcceptMessage({ receiverId: acc.receiverId, initiatorId: me.agentId, clientSecret, initiatorKey: offer.key, receiverKey: acc.offer.key, signedAt: acc.signedAt }),
            receiverKey: acc.offer.key,
          });
        }
        const token = keys?.wsToken ?? acc.serverSecret ?? '';
        await this.o.store().setStatus(requestId, 'accepted', { peerId: acc.receiverId });
        // NET-516: a WebRTC answer opens the data channel. A Node peer also left a socket open for us, so a
        // connection that cannot get through (NAT) falls back to it; a Python peer did not.
        if (acc.webrtcAnswer) {
          try {
            const peer = await this.webrtc.complete(acc.webrtcAnswer, { url, expectedPeerId: acc.receiverId, pubkey: acc.pubkey });
            await this.o.store().remember({ peerId: acc.receiverId, peerUrl: url, pubkey: acc.pubkey, e2e: Boolean(keys || acc.pubkey) });
            return peer;
          } catch (err) {
            if (!token) throw new HandshakeError(err instanceof RtcError ? 504 : 400, err instanceof RtcError ? `Connection failed: ${err.message}` : message(err));
            this.o.logger.info('WebRTC did not connect; using the WebSocket', { peer: acc.receiverId, error: message(err) });
          }
        } else {
          this.webrtc.discardOffer(clientSecret);
        }
        const ws = await this.dial(target, url, token, acc.receiverId);
        await this.o.store().remember({ peerId: acc.receiverId, peerUrl: url, pubkey: acc.pubkey, e2e: Boolean(keys) });
        const peer = this.adopt(acc.receiverId, url, acc.pubkey, new WsLink(ws), keys, true);
        this.o.logger.info('P2P peer connected', { peer: acc.receiverId, transport: peer.transport });
        return peer;
      } finally {
        clearTimeout(timer);
        this.waiters.delete(clientSecret);
        this.webrtc.discardOffer(clientSecret);
      }
    } finally {
      if (opts.expectedPeerId) this.connecting.delete(opts.expectedPeerId);
      await this.o.store().deletePending(requestId).catch(() => undefined);
    }
  }

  /** NET-523: the handshake in the background; only the outcome is logged. */
  connectInBackground(url: string): void {
    this.track(this.connect(url).catch((err: unknown) => this.o.logger.info('P2P connect failed', { url, error: message(err) })));
  }

  /** POST to a peer through the egress guard: checked, pinned addresses, no redirects. */
  private async post(url: string, path: string, body: unknown): Promise<unknown> {
    const guard = new EgressGuard({ allowHosts: allowHosts(this.o.config()), maxRedirects: 0 });
    let res: Response;
    try {
      res = await guard.fetch(`${url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(POST_TIMEOUT_MS) });
    } catch (err) {
      throw new HandshakeError(502, `Could not reach ${url}: ${message(err)}`);
    }
    const text = await res.text().catch(() => '');
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    if (res.status >= 300) {
      // Python answers {detail}; this agent answers problem+json {title, detail}.
      const detail = isObject(json) ? str(json.detail) || str(json.title) : '';
      throw new HandshakeError(res.status >= 500 ? 502 : 400, detail ? `${url} refused: ${detail}` : `${url} answered HTTP ${res.status}`);
    }
    return json;
  }

  /** NET-517: dial the peer's socket, retrying while it gets ready. */
  private async dial(target: { url: URL; addresses?: string[] }, url: string, token: string, peerId: string): Promise<WebSocket> {
    const wsUrl = `${url.replace(/^http/i, 'ws')}${WS_PREFIX}${encodeURIComponent(this.me.agentId)}`;
    const delays = this.o.dialDelaysMs ?? [0, 1000, 2000, 4000, 8000, 16_000];
    let last = '';
    for (const delay of delays) {
      if (delay) await sleep(delay);
      if (this.stopping) break;
      try {
        return await this.openSocket(wsUrl, token, target.addresses);
      } catch (err) {
        last = message(err);
      }
    }
    throw new HandshakeError(502, `Could not connect to peer ${peerId} after ${delays.length} attempt(s): ${last}`);
  }

  private openSocket(wsUrl: string, token: string, addresses: string[] | undefined): Promise<WebSocket> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl, {
        headers: { authorization: `Bearer ${token}` }, maxPayload: 4 * MAX_FRAME_BYTES, handshakeTimeout: 10_000, followRedirects: false,
        ...(addresses ? { lookup: pinnedLookup(addresses) } : {}),
      });
      const fail = (why: string) => {
        ws.removeAllListeners();
        ws.on('error', () => undefined);
        ws.terminate();
        reject(new Error(why));
      };
      ws.once('open', () => {
        ws.removeAllListeners();
        resolve(ws);
      });
      ws.once('unexpected-response', (_req, res) => fail(`HTTP ${res.statusCode ?? '?'}`));
      ws.once('error', (err) => fail(err.message));
    });
  }

  /** NET-515: the receiver's accept arrives. */
  async receiveAccept(body: Record<string, unknown>): Promise<{ status: 'ok' }> {
    const s = this.settings;
    if (!s.enabled) throw new HandshakeError(503, P2P_OFF);
    const clientSecret = str(body.client_secret);
    const row = clientSecret ? await this.o.store().outboundBySecret(clientSecret) : undefined;
    if (!row || row.status !== 'pending') throw new HandshakeError(404, 'No pending connection request matches this accept.');
    const w = this.waiters.get(clientSecret);
    if (!w || w.done) throw new HandshakeError(409, 'That connection request is no longer being waited on.');
    const receiverId = str(body.receiver_id);
    const pubkey = str(body.receiver_pubkey) || undefined;
    const serverSecret = str(body.server_secret) || undefined;
    const webrtcAnswer = str(body.webrtc_answer) || undefined;
    const offer = body.e2e === undefined || body.e2e === null ? undefined : parseOffer(body.e2e);
    if (body.e2e !== undefined && body.e2e !== null && !offer) throw new HandshakeError(400, 'Accept rejected: the end-to-end key is malformed.');
    if (webrtcAnswer && !w.sentOffer) throw new HandshakeError(400, 'Accept rejected: a WebRTC answer, but this agent made no WebRTC offer.');
    if (!offer && !serverSecret && !webrtcAnswer) throw new HandshakeError(400, 'An accept must carry a server_secret, a WebRTC answer or an end-to-end key.');
    const signedAt = Number(body.signed_at ?? 0);
    const problem = checkSigned(receiverId, pubkey, str(body.signature) || undefined, body.signed_at as number | string | undefined,
      acceptMessage({ receiverId, clientSecret, webrtcAnswer, serverSecret, signedAt }), this.nowSeconds());
    if (problem && (s.require_signed || problem !== 'unsigned')) throw new HandshakeError(400, `Accept rejected: ${problem}.`);
    if (!problem && this.replays.replayed(str(body.signature), signedAt, this.nowSeconds())) throw new HandshakeError(400, 'Accept rejected: this signed accept was already used.');
    // A signed accept covers the WebRTC answer, and so the peer's DTLS fingerprint: that link is end to end encrypted (ADR 0027).
    const secureRtc = Boolean(webrtcAnswer && !problem && pubkey);
    if (receiverId === this.me.agentId) throw new HandshakeError(400, SELF_CONNECT_ID_MESSAGE);
    if (w.expectedPeerId && receiverId !== w.expectedPeerId) {
      const err = new HandshakeError(400, `${w.url} answered as agent ${receiverId}, not the expected contact ${w.expectedPeerId}.`);
      w.done = true;
      w.reject(err);
      throw err;
    }
    const contact = await this.o.store().contact(receiverId);
    if (problem === 'unsigned' && contact?.pubkey) throw new HandshakeError(400, 'Accept rejected: unsigned, but this contact signed before.');
    if (offer) {
      if (problem || !pubkey) throw new HandshakeError(400, 'Accept rejected: an end-to-end key needs a signed accept.');
      const msg = e2eAcceptMessage({ receiverId, initiatorId: this.me.agentId, clientSecret, initiatorKey: w.offerKey, receiverKey: offer.key, signedAt });
      if (!offerVerifies(pubkey, offer, msg)) throw new HandshakeError(400, 'Accept rejected: the end-to-end key is not signed by the receiving agent.');
    } else if (!secureRtc) {
      if (contact?.e2e) throw new HandshakeError(400, 'Accept rejected: this contact used end-to-end encryption before; a plaintext accept claiming to be it is refused.');
      if (!s.allow_plaintext) {
        const err = new HandshakeError(400, `${w.url} cannot encrypt end to end (an older or Python agent?), and network.p2p.allow_plaintext is off.`);
        w.done = true;
        w.reject(err);
        throw new HandshakeError(400, 'Accept rejected: this agent only connects end-to-end encrypted.');
      }
    }
    w.done = true;
    w.resolve({ receiverId, pubkey: problem ? null : (pubkey ?? null), ...(serverSecret ? { serverSecret } : {}), ...(offer ? { offer } : {}), ...(webrtcAnswer ? { webrtcAnswer } : {}), signedAt });
    return { status: 'ok' };
  }

  // ---- inbound (B) -----------------------------------------------------------------------

  /** NET-509–512: a stranger (or a contact) asks to connect. */
  async receiveRequest(body: Record<string, unknown>, address: string): Promise<{ status: 'pending' | 'auto_accepting'; request_id: string }> {
    const s = this.settings;
    if (!s.enabled) throw new HandshakeError(503, P2P_OFF);
    // D16 / SEC-V23: every request counts, good or bad.
    const now = this.o.now();
    const recent = (this.hits.get(address) ?? []).filter((t) => t > now - 3_600_000);
    recent.push(now);
    this.hits.set(address, recent);
    if (recent.length > s.requests_per_hour) throw new HandshakeError(429, 'Too many connection requests from this address; try again later.');
    const store = this.o.store();
    if ((await store.waiting()).length >= s.max_pending) throw new HandshakeError(429, 'Too many connection requests are waiting for approval; try again later.');
    const config = this.o.config();
    const initiatorUrl = trimUrl(str(body.initiator_url));
    try {
      await checkPeerUrl(initiatorUrl, allowHosts(config));
    } catch (err) {
      throw new HandshakeError(400, err instanceof PeerUrlError ? err.message : message(err));
    }
    const initiatorId = str(body.initiator_id);
    if (!initiatorId) throw new HandshakeError(400, 'initiator_id is required.');
    if (initiatorId === this.me.agentId) throw new HandshakeError(400, SELF_CONNECT_ID_MESSAGE);
    const clientSecret = str(body.client_secret);
    if (clientSecret.length < 16) throw new HandshakeError(400, 'client_secret is missing or too short.');
    const own = publicUrl(config);
    const pubkey = str(body.initiator_pubkey) || undefined;
    const signedAt = Number(body.signed_at ?? 0);
    const webrtcOffer = str(body.webrtc_offer) || undefined;
    const problem = checkSigned(initiatorId, pubkey, str(body.signature) || undefined, body.signed_at as number | string | undefined,
      requestMessage({ initiatorId, initiatorUrl, receiverUrl: own, clientSecret, webrtcOffer, signedAt }), this.nowSeconds());
    if (problem && (s.require_signed || problem !== 'unsigned')) throw new HandshakeError(400, `Connection request rejected: ${problem}.`);
    if (!problem && this.replays.replayed(str(body.signature), signedAt, this.nowSeconds())) throw new HandshakeError(400, 'Connection request rejected: this signed request was already used.');
    // A signed request covers its WebRTC offer (and so the DTLS fingerprint): answering it gives an end to end encrypted link (ADR 0027).
    // NET-511: an offer over 16 KiB is dropped, so it cannot make the request count as encrypted either.
    const usableOffer = webrtcOffer && webrtcOffer.length <= MAX_CODE_CHARS ? webrtcOffer : undefined;
    const secureRtc = Boolean(usableOffer && !problem && pubkey && this.webrtc.status().enabled);
    const offer = body.e2e === undefined || body.e2e === null ? undefined : parseOffer(body.e2e);
    if (body.e2e !== undefined && body.e2e !== null && !offer) throw new HandshakeError(400, 'Connection request rejected: the end-to-end key is malformed.');
    const contact = await store.contact(initiatorId);
    if (problem === 'unsigned' && contact?.pubkey) throw new HandshakeError(400, 'Connection request rejected: unsigned, but this contact signed before.');
    if (offer) {
      if (problem || !pubkey) throw new HandshakeError(400, 'Connection request rejected: an end-to-end key needs a signed request.');
      if (!offerVerifies(pubkey, offer, e2eRequestMessage({ initiatorId, receiverUrl: own, clientSecret, key: offer.key, signedAt }))) {
        throw new HandshakeError(400, 'Connection request rejected: the end-to-end key is not signed by the requesting agent.');
      }
    } else if (!secureRtc) {
      if (contact?.e2e) throw new HandshakeError(400, 'Connection request rejected: this contact used end-to-end encryption before; a plaintext request claiming to be it is refused.');
      if (!s.allow_plaintext) throw new HandshakeError(400, 'Connection request rejected: this agent only accepts end-to-end encrypted connections.');
    }
    // NET-510: both sides dialling each other: the smaller id's own attempt wins, so a larger id's request is refused (as Python).
    if (this.connecting.has(initiatorId) && this.me.agentId < initiatorId) throw new HandshakeError(409, "Simultaneous reconnect — this side's outbound attempt takes precedence.");
    const requestId = randomUUID().replace(/-/g, '');
    await store.addPending({
      requestId, role: 'inbound', peerId: initiatorId, peerUrl: initiatorUrl, clientSecret, pubkey: problem ? null : (pubkey ?? null),
      e2e: offer ? JSON.stringify({ ...offer, signedAt }) : null, address, ttlMs: HANDSHAKE_TTL_MS,
    });
    // The secret itself stays in memory for the five minutes the request may wait (spec 09 D12).
    this.inboundSecrets.set(requestId, { secret: clientSecret, expiresAt: this.o.now() + HANDSHAKE_TTL_MS });
    if (webrtcOffer && this.webrtc.status().enabled) this.webrtc.park(requestId, webrtcOffer);
    // NET-512: known contacts and teammates (signed) go straight through; strangers wait for the operator.
    const trusted = problem ? Boolean(contact && !contact.pubkey && sameEndpoint(initiatorUrl, contact.peerUrl)) : Boolean(contact || this.o.teams()?.membership(initiatorId));
    if (trusted) {
      this.track(this.approve(requestId).catch((err: unknown) => this.o.logger.warn('P2P auto-accept failed; the request waits for the operator', { peer: initiatorId, error: message(err) })));
      return { status: 'auto_accepting', request_id: requestId };
    }
    const encrypted = Boolean(offer) || secureRtc;
    this.o.logger.info('P2P connection request waiting for approval', { peer: initiatorId, url: initiatorUrl, encrypted });
    for (const fn of this.requestListeners) fn({ requestId, peerId: initiatorId, peerUrl: initiatorUrl, encrypted });
    return { status: 'pending', request_id: requestId };
  }

  /** NET-513: accept an inbound request (the operator, or the auto-accept). */
  async approve(requestId: string): Promise<{ request_id: string; peer_id: string; transport: Transport }> {
    const store = this.o.store();
    const row = await store.pending(requestId);
    if (!row || row.role !== 'inbound' || row.status !== 'pending') throw new HandshakeError(404, 'No pending connection request with that id.');
    if (!this.settings.enabled) throw new HandshakeError(503, P2P_OFF);
    const held = this.inboundSecrets.get(requestId);
    if (!held || held.expiresAt < this.o.now() || secretHash(held.secret) !== row.secretHash) {
      throw new HandshakeError(410, 'This request can no longer be accepted here (it expired, or this agent restarted since it came in); ask the other agent to connect again.');
    }
    const clientSecret = held.secret;
    // Claimed before any await that could let a second approval in.
    await store.setStatus(requestId, 'accepted');
    const me = this.me;
    const own = publicUrl(this.o.config());
    const signedAt = this.nowSeconds();
    const stored = row.e2e ? (JSON.parse(row.e2e) as E2eOffer & { signedAt: number }) : undefined;
    let keys: SessionKeys | undefined;
    let out: E2eOffer | undefined;
    let serverSecret: string | undefined;
    if (stored) {
      const eph = new Ephemeral();
      const accMsg = (key: string) => e2eAcceptMessage({ receiverId: me.agentId, initiatorId: row.peerId, clientSecret, initiatorKey: stored.key, receiverKey: key, signedAt });
      out = eph.offer(me, accMsg);
      keys = sessionKeys(eph.agree(stored.key), {
        requestMessage: e2eRequestMessage({ initiatorId: row.peerId, receiverUrl: own, clientSecret, key: stored.key, signedAt: stored.signedAt }),
        initiatorKey: stored.key, acceptMessage: accMsg(out.key), receiverKey: out.key,
      });
    }
    // NET-513: answer the request's WebRTC offer, if it made one; the channel becomes the link when it opens.
    let webrtcAnswer: string | undefined;
    const rtcOffer = this.webrtc.take(requestId);
    if (rtcOffer && this.webrtc.status().enabled) {
      try {
        const o = decodeCode(rtcOffer);
        if (o.role !== 'offer' || o.agent_id !== row.peerId) throw new CodeError(`the offer is from ${o.agent_id}, not ${row.peerId}`);
        webrtcAnswer = await this.webrtc.answer(o, { url: row.peerUrl, pubkey: row.pubkey });
      } catch (err) {
        this.o.logger.warn('Could not answer the WebRTC offer; the WebSocket is used instead', { peer: row.peerId, error: message(err) });
      }
    }
    // Without E2E keys or a (signed) WebRTC link, only a plaintext peer that is allowed gets a socket secret.
    if (!keys && !webrtcAnswer) {
      if (!this.settings.allow_plaintext) {
        await store.setStatus(requestId, 'pending');
        throw new HandshakeError(502, 'Could not answer the WebRTC offer, and network.p2p.allow_plaintext is off, so there is no other way to connect.');
      }
      serverSecret = randomBytes(32).toString('base64url');
    }
    // Ready before the accept goes out: the initiator dials as soon as it has it.
    const token = keys?.wsToken ?? serverSecret ?? '';
    if (token) this.accepted.set(row.peerId, { requestId, token, ...(keys ? { keys } : {}), pubkey: row.pubkey, url: row.peerUrl, expiresAt: this.o.now() + HANDSHAKE_TTL_MS });
    // The contact too: the socket can open, and drop, before the accept's reply comes back, and
    // the redial that follows must find a known contact, not a stranger waiting for the operator.
    const known = Boolean(await store.contact(row.peerId));
    await store.remember({ peerId: row.peerId, peerUrl: row.peerUrl, pubkey: row.pubkey, e2e: Boolean(keys || (webrtcAnswer && row.pubkey)) });
    try {
      await this.post(row.peerUrl, '/api/v1/network/accept', {
        receiver_id: me.agentId, client_secret: clientSecret, status: 'accepted', receiver_pubkey: me.pubkey, signed_at: signedAt,
        signature: me.sign(acceptMessage({ receiverId: me.agentId, clientSecret, webrtcAnswer, serverSecret, signedAt })),
        ...(serverSecret ? { server_secret: serverSecret } : {}), ...(out ? { e2e: out } : {}), ...(webrtcAnswer ? { webrtc_answer: webrtcAnswer } : {}),
      });
    } catch (err) {
      if (this.accepted.get(row.peerId)?.requestId === requestId) this.accepted.delete(row.peerId);
      this.webrtc.abandonAnswer(row.peerId);
      // A peer met only through this request is not a contact until the accept reaches it.
      if (!known) await store.forget(row.peerId).catch(() => undefined);
      await store.setStatus(requestId, 'pending');
      throw new HandshakeError(502, `Could not reach initiator to accept: ${message(err)}`);
    }
    this.inboundSecrets.delete(requestId);
    // No socket will come for this request: its row has done its job.
    if (!token) await store.deletePending(requestId).catch(() => undefined);
    return { request_id: requestId, peer_id: row.peerId, transport: webrtcAnswer ? 'webrtc' : keys ? 'ws-e2e' : 'ws' };
  }

  /** Whether accepting a waiting request gives an encrypted link: E2E keys, or a signed WebRTC offer (ADR 0027). */
  pendingEncrypted(row: { requestId: string; e2e: string | null; pubkey: string | null }): boolean {
    return Boolean(row.e2e) || Boolean(row.pubkey && this.webrtc.status().enabled && this.webrtc.hasParked(row.requestId));
  }

  /** NET-514. */
  async reject(requestId: string): Promise<{ status: 'rejected' }> {
    const store = this.o.store();
    const row = await store.pending(requestId);
    if (!row || row.role !== 'inbound' || row.status !== 'pending') throw new HandshakeError(404, 'No pending connection request with that id.');
    await store.setStatus(requestId, 'rejected');
    await store.deletePending(requestId);
    this.inboundSecrets.delete(requestId);
    return { status: 'rejected' };
  }

  /** NET-518: the initiator opens its socket with the token from the accept. Checked before upgrading. */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, refuse: (status: number, title: string) => void): void {
    const path = (req.url ?? '').split('?')[0] ?? '';
    if (!this.settings.enabled || this.stopping) return refuse(503, 'Service Unavailable');
    let peerId: string;
    try {
      peerId = decodeURIComponent(path.slice(WS_PREFIX.length));
    } catch {
      return refuse(404, 'Not Found');
    }
    const entry = this.accepted.get(peerId);
    const auth = req.headers.authorization ?? '';
    const bearer = /^Bearer\s+(.+)$/i.exec(auth)?.[1]?.trim() ?? '';
    if (!entry || entry.expiresAt < this.o.now() || !bearer || !entry.token || !sameSecret(bearer, entry.token)) return refuse(401, 'Unauthorized');
    // Single use: a second socket with the same token is refused.
    this.accepted.delete(peerId);
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      void this.o.store().deletePending(entry.requestId).catch(() => undefined);
      const peer = this.adopt(peerId, entry.url, entry.pubkey, new WsLink(ws), entry.keys, false);
      this.o.logger.info('P2P peer connected', { peer: peerId, transport: peer.transport });
    });
  }

  // ---- peers -----------------------------------------------------------------------------

  /**
   * NET-601/602/604: the peer object (reused), its new link, the old one closed quietly. A WebRTC
   * link brings its DTLS safety number (NET-710); otherwise it comes from both identity keys.
   */
  private adopt(peerId: string, url: string, pubkey: string | null, link: Link, keys: SessionKeys | undefined, initiator: boolean, dtlsSafety?: string): Peer {
    let peer = this.peerMap.get(peerId);
    if (!peer || peer.stopped) {
      peer = new Peer(peerId, url, pubkey);
      this.peerMap.set(peerId, peer);
    }
    peer.url = url;
    if (pubkey) peer.pubkey = pubkey;
    peer.safetyNumber = dtlsSafety ?? (peer.pubkey ? safetyNumber(this.me.pubkey, peer.pubkey) : null);
    const channel = keys ? new E2eChannel({ keys, initiator, ownId: this.me.agentId, peerId }) : undefined;
    const old = peer.attach(link, channel, initiator, this.o.now());
    // The old link's close finds it is no longer current (NET-603), so it changes nothing.
    old?.close(1000, 'replaced');
    const target = peer;
    link.onMessage((text) => this.inbound(target, link, text));
    link.onClose(() => this.lost(target, link));
    return peer;
  }

  /** NET-606/607: a frame from a peer, opened, checked and handed to the listeners. */
  private inbound(peer: Peer, link: Link, raw: string): void {
    let text: string;
    try {
      text = peer.open(link, raw);
    } catch (err) {
      if (err instanceof E2eError && peer.isCurrent(link)) {
        this.o.logger.warn('P2P frame refused; closing the connection', { peer: peer.peerId, reason: err.message });
        link.close(1008, 'encryption error');
      }
      return;
    }
    if (Buffer.byteLength(text, 'utf8') > MAX_FRAME_BYTES) return this.error(peer, 'Payload too large.');
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return this.error(peer, 'Invalid JSON.');
    }
    if (!isObject(parsed)) return this.error(peer, 'Invalid JSON.');
    const frame: PeerFrame = {
      type: str(parsed.type), payload: isObject(parsed.payload) ? parsed.payload : {},
      ...(typeof parsed.sender_id === 'string' ? { sender_id: parsed.sender_id } : {}), ...(typeof parsed.timestamp === 'string' ? { timestamp: parsed.timestamp } : {}),
    };
    if (frame.type === 'heartbeat') return;
    const now = this.o.now();
    const recent = (this.frames.get(peer.peerId) ?? []).filter((t) => t > now - 60_000);
    if (recent.length >= FRAMES_PER_MINUTE) {
      this.o.logger.warn('P2P peer is sending too fast; frame dropped', { peer: peer.peerId });
      return;
    }
    recent.push(now);
    this.frames.set(peer.peerId, recent);
    for (const fn of this.frameListeners) {
      try {
        fn(peer, frame);
      } catch (err) {
        this.o.logger.warn('P2P frame handler failed', { peer: peer.peerId, error: message(err) });
      }
    }
  }

  /** D18: error frames carry a fixed text, never internals. */
  private error(peer: Peer, text: string): void {
    this.send(peer.peerId, 'error', { message: text });
  }

  /**
   * NET-603 + D14: the live link dropped. The initiator does a fresh handshake as a known contact;
   * a peer met through a pasted code has no address to redial.
   */
  private lost(peer: Peer, link: Link): void {
    if (!peer.detach(link)) return;
    this.o.logger.info('P2P peer disconnected', { peer: peer.peerId });
    if (peer.stopped || this.stopping || !peer.initiator || !/^https?:/i.test(peer.url)) {
      if (this.peerMap.get(peer.peerId) === peer && !peer.transport) this.peerMap.delete(peer.peerId);
      return;
    }
    this.track(this.redial(peer));
  }

  private async redial(peer: Peer): Promise<void> {
    for (const delay of this.o.redialDelaysMs ?? [1000, 2000, 4000, 8000, 16_000]) {
      await sleep(delay);
      if (peer.stopped || this.stopping || peer.transport || this.peerMap.get(peer.peerId) !== peer) return;
      try {
        await this.connect(peer.url, { expectedPeerId: peer.peerId, timeoutMs: 60_000 });
        return;
      } catch (err) {
        this.o.logger.info('P2P reconnect attempt failed', { peer: peer.peerId, error: message(err) });
      }
    }
    if (this.peerMap.get(peer.peerId) === peer && !peer.transport) this.peerMap.delete(peer.peerId);
    this.o.logger.warn('P2P gave up reconnecting', { peer: peer.peerId });
  }

  /** Ends the connection to a peer for good (no redial). */
  disconnect(peerId: string): boolean {
    const peer = this.peerMap.get(peerId);
    if (!peer) return false;
    peer.stop(1000, 'closed by the operator');
    this.peerMap.delete(peerId);
    return true;
  }

  /** NET-520: at start, reconnect to every contact that is not already connected. */
  reconnectAll(): void {
    const s = this.settings;
    if (!s.enabled || !publicUrl(this.o.config())) return;
    this.track((async () => {
      const contacts = await this.o.store().contacts();
      // Contacts met through a pasted code have no address (`webrtc`): they connect again by a new code.
      await Promise.all(contacts.filter((c) => c.peerId !== this.me.agentId && !this.peer(c.peerId) && /^https?:/i.test(c.peerUrl)).map(async (c) => {
        try {
          await this.connect(c.peerUrl, { expectedPeerId: c.peerId, timeoutMs: 60_000 });
        } catch (err) {
          this.o.logger.info('P2P reconnect at start failed', { peer: c.peerId, error: message(err) });
        }
      }));
    })());
  }

  /** NET-522: expired handshakes, tokens and counters go. */
  async sweep(): Promise<void> {
    const now = this.o.now();
    for (const [id, a] of this.accepted) if (a.expiresAt < now) this.accepted.delete(id);
    for (const [id, h] of this.inboundSecrets) if (h.expiresAt < now) this.inboundSecrets.delete(id);
    for (const [k, v] of this.hits) if (!v.some((t) => t > now - 3_600_000)) this.hits.delete(k);
    for (const [k, v] of this.frames) if (!v.some((t) => t > now - 60_000)) this.frames.delete(k);
    this.webrtc.sweep();
    await this.o.store().sweep();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    for (const w of this.waiters.values()) if (!w.done) w.reject(new HandshakeError(503, 'the agent is stopping'));
    for (const peer of this.peerMap.values()) peer.stop(1001, 'agent is stopping');
    this.peerMap.clear();
    this.webrtc.stop();
    for (const ws of this.wss.clients) ws.terminate();
    await Promise.allSettled([...this.background]);
  }
}
