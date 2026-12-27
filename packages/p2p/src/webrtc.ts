import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Logger } from '@oneagento/kernel';
import type { AgentIdentity } from '@oneagento/network';
import { CodeError, MAX_CODE_CHARS, codeSigner, decodeCode, dtlsSafetyNumber, makeCode } from './codes.ts';
import type { ConnectionCode } from './codes.ts';
import { RtcLink } from './peer.ts';
import type { Link, Peer } from './peer.ts';
import type { RtcConnection, RtcProvider } from './rtc.ts';
import type { P2pStore } from './store.ts';
import { SELF_CONNECT_CODE_MESSAGE } from './urls.ts';

/** A connection that did not open (NET-708's RuntimeError): the route answers 504. */
export class RtcError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RtcError';
  }
}

/** NET-705: a person relaying a code takes longer than a handshake. */
export const INVITE_TTL_MS = 10 * 60_000;
/** NET-511: at most this many offers wait inside handshake requests. */
const MAX_PARKED = 100;
export const NOT_INSTALLED = 'WebRTC is not installed on this agent: add the plugin with `agento plugin add @oneagento/network-webrtc`.';
export const WEBRTC_OFF = 'WebRTC is off on this agent (webrtc.enabled).';
export const RTC_FAILED_TEXT = 'Direct connection failed — the two agents could not reach each other (often both are behind symmetric NAT). Configure webrtc.turn_url (a TURN relay) on either agent and try again.';

interface Offer {
  conn: RtcConnection;
  /** The SDP as sent in the code (the safety number is made from the SDPs as exchanged). */
  sdp: string;
  nonce: string;
  requestId: string;
  createdAt: number;
}

export interface WebRtcDeps {
  provider: () => RtcProvider | undefined;
  identity: () => AgentIdentity;
  store: () => P2pStore;
  /** `network.p2p.require_signed`: unsigned (Python) codes are refused while it is on. */
  requireSigned: () => boolean;
  now: () => number;
  logger: Logger;
  /** Makes the link the peer's live one (NET-602), with the DTLS safety number (NET-710). */
  adopt: (a: { peerId: string; url: string; pubkey: string | null; link: Link; initiator: boolean; safetyNumber: string }) => Peer;
}

const sameSecret = (a: string, b: string): boolean => timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());

/**
 * WebRTC links between agents (spec 14 §4.8, ADR 0027): offers and answers in connection codes,
 * either inside the signed P2P handshake or pasted by people (an invite), and the data channel
 * that becomes the peer's link once it opens.
 */
export class WebRtc {
  private readonly d: WebRtcDeps;
  /** Offers this side made, by nonce, until an answer comes (NET-704). */
  private readonly offers = new Map<string, Offer>();
  /** Offers that came inside a handshake request, by request id, until the operator decides (NET-511). */
  private readonly parked = new Map<string, { code: string; at: number }>();
  /** Answers this side gave whose channel has not opened yet, by peer (NET-707). */
  private readonly answers = new Map<string, { conn: RtcConnection; at: number }>();

  constructor(d: WebRtcDeps) {
    this.d = d;
  }

  /** The provider, when WebRTC is installed and on. */
  private ready(): RtcProvider | undefined {
    const p = this.d.provider();
    return p?.settings().enabled ? p : undefined;
  }

  /** Throws the reason WebRTC cannot be used right now. */
  private need(): RtcProvider {
    const p = this.d.provider();
    if (!p) throw new RtcUnavailable(NOT_INSTALLED);
    if (!p.settings().enabled) throw new RtcUnavailable(WEBRTC_OFF);
    return p;
  }

  status(): { installed: boolean; enabled: boolean; library: string | null } {
    const p = this.d.provider();
    return { installed: Boolean(p), enabled: Boolean(p?.settings().enabled), library: p?.library ?? null };
  }

  /** Whether the handshake should carry an offer (NET-507). */
  inHandshake(): boolean {
    return Boolean(this.ready()?.settings().inHandshake);
  }

  private nowSeconds(): number {
    return Math.floor(this.d.now() / 1000);
  }

  // ---- offers ----------------------------------------------------------------------------

  /** NET-704/706: an offer, parked under its nonce until the answer comes. */
  async offer(nonce: string, requestId: string): Promise<string> {
    const conn = this.need().create();
    try {
      const sdp = await conn.offer();
      this.offers.set(nonce, { conn, sdp, nonce, requestId, createdAt: this.d.now() });
      return makeCode(this.d.identity(), { role: 'offer', nonce, sdp, type: 'offer' }, this.nowSeconds());
    } catch (err) {
      conn.close();
      throw err;
    }
  }

  /** NET-711: an offer that will not be answered. */
  discardOffer(nonce: string): void {
    const o = this.offers.get(nonce);
    if (!o) return;
    this.offers.delete(nonce);
    o.conn.close();
  }

  /** NET-705: an invite to paste; the pending row is only for the operator's list (NET-713). */
  async createInvite(): Promise<{ invite_code: string; request_id: string }> {
    this.need();
    const nonce = randomBytes(32).toString('base64url');
    const requestId = randomUUID().replace(/-/g, '');
    const code = await this.offer(nonce, requestId);
    await this.d.store().addPending({ requestId, role: 'outbound', peerId: '', peerUrl: 'webrtc', clientSecret: nonce, pubkey: null, e2e: null, address: null, ttlMs: INVITE_TTL_MS });
    return { invite_code: code, request_id: requestId };
  }

  // ---- parked offers (handshake) ---------------------------------------------------------

  /** NET-511: an offer inside a handshake request waits for the decision. */
  park(requestId: string, code: string): void {
    if (code.length > MAX_CODE_CHARS) return this.d.logger.warn('P2P request carried an oversized WebRTC offer; ignored', { request: requestId });
    if (this.parked.size >= MAX_PARKED) return this.d.logger.warn('Too many WebRTC offers waiting; this one is ignored', { request: requestId });
    this.parked.set(requestId, { code, at: this.d.now() });
  }

  hasParked(requestId: string): boolean {
    return this.parked.has(requestId);
  }

  take(requestId: string): string | undefined {
    const p = this.parked.get(requestId);
    this.parked.delete(requestId);
    return p?.code;
  }

  /** The agent an offer claims, without building anything (NET-711). */
  static offerAgentId(code: string): string {
    const c = decodeCode(code);
    if (c.role !== 'offer') throw new CodeError('expected an offer');
    return c.agent_id;
  }

  // ---- answers ---------------------------------------------------------------------------

  /**
   * NET-707: answer an offer. When the channel opens, it becomes the peer's link. `url` is the
   * peer's address for a handshake, `webrtc` for a pasted invite.
   */
  async answer(offer: ConnectionCode, peer: { url: string; pubkey: string | null }): Promise<string> {
    const conn = this.need().create();
    const peerId = offer.agent_id;
    this.abandonAnswer(peerId);
    this.answers.set(peerId, { conn, at: this.d.now() });
    let localSdp = '';
    conn.onOpen((channel) => {
      if (this.answers.get(peerId)?.conn === conn) this.answers.delete(peerId);
      // NET-710 over the SDPs as exchanged in the codes, as Python does: a library's own copy of the
      // remote description may drop lines (libdatachannel keeps one of aiortc's three fingerprints).
      const safetyNumber = dtlsSafetyNumber(localSdp || conn.localSdp(), offer.sdp);
      // NET-709: attached inside the open callback, so no frame can be missed.
      this.d.adopt({ peerId, url: peer.url, pubkey: peer.pubkey, link: new RtcLink(conn, channel), initiator: false, safetyNumber });
      this.d.logger.info('P2P peer connected', { peer: peerId, transport: 'webrtc' });
      if (peer.url === 'webrtc') void this.rememberPasted(peerId, peer.pubkey);
    });
    conn.onState((state) => {
      if ((state === 'failed' || state === 'closed') && this.answers.get(peerId)?.conn === conn) {
        this.answers.delete(peerId);
        conn.close();
      }
    });
    try {
      const sdp = await conn.answer(offer.sdp);
      localSdp = sdp;
      return makeCode(this.d.identity(), { role: 'answer', nonce: offer.nonce, sdp, type: 'answer' }, this.nowSeconds());
    } catch (err) {
      this.abandonAnswer(peerId);
      throw new CodeError(`Could not answer the connection code: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** NET-711: an answer that was never delivered. */
  abandonAnswer(peerId: string): void {
    const a = this.answers.get(peerId);
    if (!a) return;
    this.answers.delete(peerId);
    a.conn.close();
  }

  /** NET-707 for a pasted invite: checks who made it, then answers. */
  async acceptInvite(raw: string): Promise<{ answer_code: string; peer_id: string }> {
    this.need();
    const offer = decodeCode(raw);
    const me = this.d.identity();
    if (offer.agent_id === me.agentId) throw new CodeError(SELF_CONNECT_CODE_MESSAGE);
    if (offer.role !== 'offer') throw new CodeError('That code is an answer, not an invite — did you mean complete_p2p_connection?');
    const pubkey = await this.prove(offer);
    const code = await this.answer(offer, { url: 'webrtc', pubkey });
    return { answer_code: code, peer_id: offer.agent_id };
  }

  /**
   * Who made a pasted code. A signed code proves its agent (and so its DTLS fingerprint).
   * An unsigned one (Python's) only claims an id: refused while `require_signed` is on, and
   * never accepted for a contact that signs.
   */
  private async prove(code: ConnectionCode): Promise<string | null> {
    const { pubkey, problem } = codeSigner(code, this.nowSeconds(), INVITE_TTL_MS / 1000);
    if (problem && problem !== 'unsigned') throw new CodeError(`That connection code was refused: ${problem}.`);
    if (problem === 'unsigned') {
      if (this.d.requireSigned()) throw new CodeError('That connection code is not signed (a Python agent\'s?), and network.p2p.require_signed is on: nothing proves which agent made it.');
      const contact = await this.d.store().contact(code.agent_id);
      if (contact?.pubkey) throw new CodeError(`That code claims to come from ${code.agent_id}, a contact that signs, but it is not signed.`);
    }
    return pubkey;
  }

  // ---- completing ------------------------------------------------------------------------

  /**
   * NET-708: the answer to one of this side's offers. Resolves once the channel is open, with the
   * peer as `adopt` made it. `expectedPeerId`: inside a handshake, the agent that accepted.
   */
  async complete(raw: string, peer: { url: string; expectedPeerId?: string; pubkey?: string | null }): Promise<Peer> {
    const provider = this.need();
    const answer = decodeCode(raw);
    const me = this.d.identity();
    if (answer.agent_id === me.agentId) throw new CodeError(SELF_CONNECT_CODE_MESSAGE);
    if (answer.role !== 'answer') throw new CodeError('That code is an invite, not an answer — did you mean accept_p2p_invite?');
    if (peer.expectedPeerId && answer.agent_id !== peer.expectedPeerId) throw new CodeError(`The WebRTC answer came from ${answer.agent_id}, not from ${peer.expectedPeerId}, which accepted.`);
    const offer = [...this.offers.values()].find((o) => sameSecret(o.nonce, answer.nonce));
    if (!offer) throw new CodeError('No matching pending invite for this answer code — it may have expired (10 minutes), been used already, or belong to another agent\'s invite.');
    // In a handshake the accept's signature already proved the answer; a pasted one proves itself.
    const pubkey = peer.pubkey !== undefined ? peer.pubkey : await this.prove(answer);
    this.offers.delete(offer.nonce);
    const conn = offer.conn;
    const timeoutMs = provider.settings().connectTimeoutMs;
    const opened = await new Promise<Peer>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const state = conn.state();
        conn.close();
        reject(new RtcError(state === 'failed' ? RTC_FAILED_TEXT : `Timed out after ${Math.round(timeoutMs / 1000)}s waiting for the connection to open.`));
      }, timeoutMs);
      timer.unref();
      conn.onState((state) => {
        if (settled || state !== 'failed') return;
        settled = true;
        clearTimeout(timer);
        conn.close();
        reject(new RtcError(RTC_FAILED_TEXT));
      });
      conn.onOpen((channel) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const safetyNumber = dtlsSafetyNumber(offer.sdp, answer.sdp);
        resolve(this.d.adopt({ peerId: answer.agent_id, url: peer.url, pubkey, link: new RtcLink(conn, channel), initiator: true, safetyNumber }));
      });
      try {
        conn.accept(answer.sdp);
      } catch (err) {
        settled = true;
        clearTimeout(timer);
        conn.close();
        reject(new CodeError(`Could not use the answer code: ${err instanceof Error ? err.message : String(err)}`));
      }
    });
    await this.d.store().deletePending(offer.requestId).catch(() => undefined);
    this.d.logger.info('P2P peer connected', { peer: answer.agent_id, transport: 'webrtc' });
    if (peer.url === 'webrtc') await this.rememberPasted(answer.agent_id, pubkey);
    return opened;
  }

  /**
   * A peer met through pasted codes becomes a contact only when its code proved who it is:
   * then its conversation is kept, and an unsigned code claiming it is refused later. It has
   * no address (`webrtc`) unless it was already a contact with one.
   */
  private async rememberPasted(peerId: string, pubkey: string | null): Promise<void> {
    if (!pubkey) return;
    try {
      const known = await this.d.store().contact(peerId);
      await this.d.store().remember({ peerId, peerUrl: known ? '' : 'webrtc', pubkey, e2e: true });
    } catch (err) {
      this.d.logger.warn('Could not record the WebRTC contact', { peer: peerId, error: err instanceof Error ? err.message : String(err) });
    }
  }

  /** NET-712: offers and answers older than 10 minutes go. */
  sweep(): void {
    const old = this.d.now() - INVITE_TTL_MS;
    for (const o of [...this.offers.values()]) if (o.createdAt < old) this.discardOffer(o.nonce);
    for (const [id, p] of this.parked) if (p.at < old) this.parked.delete(id);
    for (const [id, a] of this.answers) if (a.at < old) this.abandonAnswer(id);
  }

  stop(): void {
    for (const o of [...this.offers.values()]) this.discardOffer(o.nonce);
    for (const id of [...this.answers.keys()]) this.abandonAnswer(id);
    this.parked.clear();
  }
}

/** WebRTC is not installed or is off: the route answers 503. */
export class RtcUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RtcUnavailable';
  }
}
