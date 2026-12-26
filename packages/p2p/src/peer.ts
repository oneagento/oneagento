import type { WebSocket } from 'ws';
import { E2eError } from './e2e.ts';
import type { E2eChannel } from './e2e.ts';
import type { RtcChannel, RtcConnection } from './rtc.ts';

/** A v1 frame (NET-615): what peers exchange, inside an encrypted frame when E2E is on. */
export interface PeerFrame {
  type: string;
  sender_id?: string;
  timestamp?: string;
  payload: Record<string, unknown>;
}

/** NET-606: a frame over 64 KiB (UTF-8) is refused. */
export const MAX_FRAME_BYTES = 64 * 1024;

export type Transport = 'ws-e2e' | 'ws' | 'webrtc';

/** One live connection to a peer: a WebSocket or a WebRTC data channel (NET-602). */
export interface Link {
  readonly kind: 'ws' | 'webrtc';
  isOpen(): boolean;
  send(text: string): void;
  close(code?: number, reason?: string): void;
  onMessage(fn: (text: string) => void): void;
  onClose(fn: () => void): void;
}

/** A WebSocket as a link; binary messages are ignored. */
export class WsLink implements Link {
  readonly kind = 'ws' as const;
  readonly ws: WebSocket;

  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on('error', () => undefined);
  }

  isOpen(): boolean {
    return this.ws.readyState === this.ws.OPEN;
  }

  send(text: string): void {
    this.ws.send(text);
  }

  close(code = 1000, reason = 'closed'): void {
    try {
      this.ws.close(code, reason);
    } catch {
      this.ws.terminate();
    }
  }

  onMessage(fn: (text: string) => void): void {
    this.ws.on('message', (data, isBinary) => {
      if (!isBinary) fn(String(data));
    });
  }

  onClose(fn: () => void): void {
    this.ws.on('close', fn);
  }
}

/**
 * A WebRTC data channel as a link (NET-709). It ends when the channel closes or the
 * connection fails or closes; closing it closes both.
 */
export class RtcLink implements Link {
  readonly kind = 'webrtc' as const;
  readonly conn: RtcConnection;
  private readonly channel: RtcChannel;
  private ended = false;
  private readonly closeFns: (() => void)[] = [];

  constructor(conn: RtcConnection, channel: RtcChannel) {
    this.conn = conn;
    this.channel = channel;
    channel.onClose(() => this.end());
    conn.onState((state) => {
      if (state === 'failed' || state === 'closed') this.end();
    });
  }

  private end(): void {
    if (this.ended) return;
    this.ended = true;
    for (const fn of this.closeFns) fn();
    try {
      this.conn.close();
    } catch {
      // already closed
    }
  }

  isOpen(): boolean {
    return !this.ended && this.channel.isOpen();
  }

  send(text: string): void {
    this.channel.send(text);
  }

  close(): void {
    try {
      this.channel.close();
    } catch {
      // already closed
    }
    this.end();
  }

  onMessage(fn: (text: string) => void): void {
    this.channel.onMessage(fn);
  }

  onClose(fn: () => void): void {
    this.closeFns.push(fn);
  }
}

/**
 * One connected agent (NET-601/602): at most one live link at a time, and the encryption
 * state that goes with it. Reused across reconnects so listeners stay attached once.
 */
export class Peer {
  readonly peerId: string;
  url: string;
  pubkey: string | null;
  safetyNumber: string | null = null;
  /** True when this side dialled (and so redials after a drop). */
  initiator = false;
  connectedAt = 0;
  stopped = false;
  private link?: Link;
  private channel?: E2eChannel;

  constructor(peerId: string, url: string, pubkey: string | null) {
    this.peerId = peerId;
    this.url = url;
    this.pubkey = pubkey;
  }

  get transport(): Transport | null {
    if (!this.link) return null;
    if (this.link.kind === 'webrtc') return 'webrtc';
    return this.channel ? 'ws-e2e' : 'ws';
  }

  /** E2E framing over a WebSocket, or a WebRTC link (DTLS between the two agents). */
  get encrypted(): boolean {
    return Boolean(this.channel) || this.link?.kind === 'webrtc';
  }

  /** Makes `link` the live one; the one it replaces is returned for the caller to close (NET-602). */
  attach(link: Link, channel: E2eChannel | undefined, initiator: boolean, now: number): Link | undefined {
    const old = this.link;
    this.link = link;
    this.channel = channel;
    this.initiator = initiator;
    this.connectedAt = now;
    return old === link ? undefined : old;
  }

  isCurrent(link: Link): boolean {
    return this.link === link;
  }

  /** NET-603: only the live link can be detached; a late close of an old one changes nothing. */
  detach(link: Link): boolean {
    if (this.link !== link) return false;
    this.link = undefined;
    this.channel = undefined;
    return true;
  }

  /** The plaintext of a received frame; throws E2eError when an encrypted link gets something that does not open. */
  open(link: Link, raw: string): string {
    if (this.link !== link) throw new E2eError('a frame from a replaced connection');
    return this.channel ? this.channel.open(raw) : raw;
  }

  /** NET-616: a send that fails is reported, never thrown. */
  send(frame: PeerFrame): boolean {
    const link = this.link;
    if (!link?.isOpen()) return false;
    try {
      const text = JSON.stringify(frame);
      link.send(this.channel ? this.channel.seal(text) : text);
      return true;
    } catch {
      return false;
    }
  }

  /** NET-617: stops for good (no redial) and closes the link. */
  stop(code = 1000, reason = 'closed'): void {
    this.stopped = true;
    const link = this.link;
    this.link = undefined;
    this.channel = undefined;
    link?.close(code, reason);
  }
}
