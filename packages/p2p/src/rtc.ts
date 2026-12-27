import { token } from '@oneagento/kernel';

/**
 * What `@oneagento/p2p` needs from a WebRTC library (ADR 0027). The plugin
 * `@oneagento/network-webrtc` provides it with node-datachannel; tests use an in-memory one.
 * Signalling is non-trickle: each SDP carries all its ICE candidates (NET-704).
 */
export interface RtcChannel {
  isOpen(): boolean;
  send(text: string): void;
  close(): void;
  onMessage(fn: (text: string) => void): void;
  onClose(fn: () => void): void;
}

export interface RtcConnection {
  /** Creates the data channel `agento` and an offer; resolves with the whole SDP once ICE gathering is done. */
  offer(): Promise<string>;
  /** Takes the other side's offer; resolves with the whole answer SDP. */
  answer(offerSdp: string): Promise<string>;
  /** Takes the other side's answer. */
  accept(answerSdp: string): void;
  /** The data channel, once open, on either side. */
  onOpen(fn: (channel: RtcChannel) => void): void;
  /** `new`, `connecting`, `connected`, `disconnected`, `failed`, `closed`. */
  onState(fn: (state: string) => void): void;
  state(): string;
  localSdp(): string;
  remoteSdp(): string;
  close(): void;
}

export interface RtcSettings {
  /** WebRTC is offered (the `webrtc.enabled` setting). */
  enabled: boolean;
  /** Offer a WebRTC link inside the P2P handshake, as well as through pasted codes. */
  inHandshake: boolean;
  /** How long a connection may take to open once both descriptions are set (NET-708: 30 s). */
  connectTimeoutMs: number;
}

export interface RtcProvider {
  readonly library: string;
  settings(): RtcSettings;
  create(): RtcConnection;
}

export const P2P_RTC = token<RtcProvider>('p2p-rtc');
