import type { RtcChannel, RtcConnection } from '@oneagento/p2p';

/** The part of node-datachannel this plugin uses (its own types are larger). */
export interface NdcDataChannel {
  isOpen(): boolean;
  sendMessage(msg: string): boolean;
  close(): void;
  onOpen(cb: () => void): void;
  onClosed(cb: () => void): void;
  onError(cb: (err: string) => void): void;
  onMessage(cb: (msg: string | Buffer | ArrayBuffer) => void): void;
}

export interface NdcPeerConnection {
  close(): void;
  setRemoteDescription(sdp: string, type: 'offer' | 'answer'): void;
  localDescription(): { type: string; sdp: string } | null;
  remoteDescription(): { type: string; sdp: string } | null;
  createDataChannel(label: string): NdcDataChannel;
  state(): string;
  gatheringState(): string;
  onStateChange(cb: (state: string) => void): void;
  onGatheringStateChange(cb: (state: string) => void): void;
  onDataChannel(cb: (dc: NdcDataChannel) => void): void;
}

export interface NdcIceServer {
  hostname: string;
  port: number;
  username?: string;
  password?: string;
  relayType?: 'TurnUdp' | 'TurnTcp' | 'TurnTls';
}

export interface NdcLibrary {
  PeerConnection: new (name: string, config: { iceServers: (string | NdcIceServer)[]; maxMessageSize?: number }) => NdcPeerConnection;
  cleanup(): void;
}

/** How long ICE gathering may take before the SDP is sent with the candidates found so far. */
const GATHER_TIMEOUT_MS = 10_000;

const text = (msg: string | Buffer | ArrayBuffer): string => (typeof msg === 'string' ? msg : Buffer.from(msg as ArrayBuffer).toString('utf8'));

/** A node-datachannel data channel as `@oneagento/p2p` wants it; one native callback, many listeners. */
class Channel implements RtcChannel {
  private readonly dc: NdcDataChannel;
  private readonly messageFns: ((text: string) => void)[] = [];
  private readonly closeFns: (() => void)[] = [];
  private closed = false;

  constructor(dc: NdcDataChannel) {
    this.dc = dc;
    dc.onMessage((msg) => {
      const t = text(msg);
      for (const fn of this.messageFns) fn(t);
    });
    dc.onClosed(() => this.ended());
    dc.onError(() => this.ended());
  }

  private ended(): void {
    if (this.closed) return;
    this.closed = true;
    for (const fn of this.closeFns) fn();
  }

  isOpen(): boolean {
    return !this.closed && this.dc.isOpen();
  }

  send(t: string): void {
    if (!this.dc.sendMessage(t)) throw new Error('the data channel did not take the message');
  }

  close(): void {
    try {
      this.dc.close();
    } catch {
      // already closed
    }
    this.ended();
  }

  onMessage(fn: (text: string) => void): void {
    this.messageFns.push(fn);
  }

  onClose(fn: () => void): void {
    this.closeFns.push(fn);
  }
}

/**
 * One WebRTC connection over node-datachannel (libdatachannel): non-trickle, so offer() and
 * answer() wait for ICE gathering and return the whole SDP (NET-704). The data channel is
 * `agento`, ordered and reliable.
 */
export class NdcConnection implements RtcConnection {
  private readonly pc: NdcPeerConnection;
  private readonly stateFns: ((state: string) => void)[] = [];
  private readonly openFns: ((channel: RtcChannel) => void)[] = [];
  private channel?: Channel;
  private closed = false;
  private readonly onClosed: (c: NdcConnection) => void;

  constructor(lib: NdcLibrary, iceServers: (string | NdcIceServer)[], onClosed: (c: NdcConnection) => void) {
    this.onClosed = onClosed;
    this.pc = new lib.PeerConnection('agento', { iceServers });
    this.pc.onStateChange((state) => {
      for (const fn of this.stateFns) fn(state);
      if (state === 'closed') this.onClosed(this);
    });
    this.pc.onDataChannel((dc) => this.ready(dc));
  }

  private ready(dc: NdcDataChannel): void {
    const open = () => {
      if (this.channel || this.closed) return;
      this.channel = new Channel(dc);
      for (const fn of this.openFns) fn(this.channel);
    };
    if (dc.isOpen()) open();
    else dc.onOpen(open);
  }

  private gathered(): Promise<string> {
    return new Promise((resolve, reject) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        const sdp = this.pc.localDescription()?.sdp;
        if (sdp) resolve(sdp);
        else reject(new Error('no local description was made'));
      };
      const timer = setTimeout(finish, GATHER_TIMEOUT_MS);
      timer.unref();
      this.pc.onGatheringStateChange((state) => {
        if (state === 'complete') finish();
      });
      if (this.pc.gatheringState() === 'complete') finish();
    });
  }

  async offer(): Promise<string> {
    // The native side starts negotiating as soon as the channel exists, so watch gathering first.
    const sdp = this.gathered();
    const dc = this.pc.createDataChannel('agento');
    this.ready(dc);
    return sdp;
  }

  async answer(offerSdp: string): Promise<string> {
    const sdp = this.gathered();
    this.pc.setRemoteDescription(offerSdp, 'offer');
    return sdp;
  }

  accept(answerSdp: string): void {
    this.pc.setRemoteDescription(answerSdp, 'answer');
  }

  onOpen(fn: (channel: RtcChannel) => void): void {
    this.openFns.push(fn);
    if (this.channel) fn(this.channel);
  }

  onState(fn: (state: string) => void): void {
    this.stateFns.push(fn);
  }

  state(): string {
    return this.closed ? 'closed' : this.pc.state();
  }

  localSdp(): string {
    return this.pc.localDescription()?.sdp ?? '';
  }

  remoteSdp(): string {
    return this.pc.remoteDescription()?.sdp ?? '';
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.pc.close();
    } catch {
      // already closed
    }
    this.onClosed(this);
  }
}

/**
 * NET-703: the STUN servers as given, plus the TURN relay when one is set. libdatachannel takes
 * `stun:host:port`; a TURN relay is passed as an object, so its password never sits in a URL.
 */
export function iceServers(s: { ice_servers: string[]; turn_url?: string; turn_username?: string; turn_credential?: string }): (string | NdcIceServer)[] {
  const out: (string | NdcIceServer)[] = [...s.ice_servers];
  const turn = s.turn_url?.trim();
  if (turn) {
    const m = /^(turns?):([^:?]+)(?::(\d+))?(?:\?transport=(udp|tcp))?$/i.exec(turn);
    if (!m) throw new Error(`webrtc.turn_url is not a TURN address (turn:host:port or turns:host:port, optionally ?transport=tcp): ${turn}`);
    const tls = (m[1] ?? '').toLowerCase() === 'turns';
    out.push({
      hostname: m[2] ?? '', port: Number(m[3] ?? (tls ? 5349 : 3478)), relayType: tls ? 'TurnTls' : m[4]?.toLowerCase() === 'tcp' ? 'TurnTcp' : 'TurnUdp',
      ...(s.turn_username ? { username: s.turn_username } : {}), ...(s.turn_credential ? { password: s.turn_credential } : {}),
    });
  }
  return out;
}
