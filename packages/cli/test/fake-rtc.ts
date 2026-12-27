import { randomBytes } from 'node:crypto';
import type { Feature } from '@oneagento/config';
import { P2P_RTC } from '@oneagento/p2p';
import type { RtcChannel, RtcConnection, RtcProvider, RtcSettings } from '@oneagento/p2p';

/**
 * An in-memory WebRTC for tests: offers and answers are SDP-shaped text naming the
 * connection, with a fingerprint line; accepting an answer opens a channel pair between the
 * two connections, or fails (`fail`) as a NAT that cannot be crossed would.
 */
const live = new Map<string, FakeConnection>();
let counter = 0;

class FakeChannel implements RtcChannel {
  other?: FakeChannel;
  private open = true;
  private readonly messageFns: ((t: string) => void)[] = [];
  private readonly closeFns: (() => void)[] = [];

  isOpen(): boolean {
    return this.open;
  }

  send(text: string): void {
    if (!this.open) throw new Error('closed');
    const other = this.other;
    setImmediate(() => other?.deliver(text));
  }

  deliver(text: string): void {
    if (this.open) for (const fn of this.messageFns) fn(text);
  }

  close(): void {
    if (!this.open) return;
    this.open = false;
    for (const fn of this.closeFns) fn();
    this.other?.close();
  }

  onMessage(fn: (t: string) => void): void {
    this.messageFns.push(fn);
  }

  onClose(fn: () => void): void {
    this.closeFns.push(fn);
  }
}

const idOf = (sdp: string): string => /a=fake-id:(\S+)/.exec(sdp)?.[1] ?? '';

export class FakeConnection implements RtcConnection {
  readonly id = `fake-${++counter}`;
  private readonly fp = randomBytes(8).toString('hex').toUpperCase().match(/../g)?.join(':') ?? '';
  private local = '';
  private remote = '';
  private st = 'new';
  private channel?: FakeChannel;
  private readonly stateFns: ((s: string) => void)[] = [];
  private readonly openFns: ((c: RtcChannel) => void)[] = [];
  private readonly provider: FakeRtc;

  constructor(provider: FakeRtc) {
    this.provider = provider;
  }

  private sdp(kind: string): string {
    return `v=0\r\na=fake-id:${this.id}\r\na=fake-kind:${kind}\r\na=fingerprint:sha-256 ${this.fp}\r\n`;
  }

  private setState(s: string): void {
    this.st = s;
    for (const fn of this.stateFns) fn(s);
  }

  async offer(): Promise<string> {
    this.local = this.sdp('offer');
    live.set(this.id, this);
    return this.local;
  }

  async answer(offerSdp: string): Promise<string> {
    if (!idOf(offerSdp)) throw new Error('not an offer this fake made');
    this.remote = offerSdp;
    this.local = this.sdp('answer');
    live.set(this.id, this);
    this.setState('connecting');
    return this.local;
  }

  accept(answerSdp: string): void {
    this.remote = answerSdp;
    const other = live.get(idOf(answerSdp));
    this.setState('connecting');
    setTimeout(() => {
      if (!other || this.provider.fail || other.provider.fail) {
        this.setState('failed');
        other?.setState('failed');
        return;
      }
      const a = new FakeChannel();
      const b = new FakeChannel();
      a.other = b;
      b.other = a;
      this.opened(a);
      other.opened(b);
    }, 10);
  }

  private opened(ch: FakeChannel): void {
    if (this.st === 'closed') return;
    this.channel = ch;
    this.setState('connected');
    for (const fn of this.openFns) fn(ch);
  }

  onOpen(fn: (c: RtcChannel) => void): void {
    this.openFns.push(fn);
    if (this.channel) fn(this.channel);
  }

  onState(fn: (s: string) => void): void {
    this.stateFns.push(fn);
  }

  state(): string {
    return this.st;
  }

  localSdp(): string {
    return this.local;
  }

  remoteSdp(): string {
    return this.remote;
  }

  close(): void {
    if (this.st === 'closed') return;
    live.delete(this.id);
    this.channel?.close();
    this.setState('closed');
  }
}

export class FakeRtc implements RtcProvider {
  readonly library = 'fake';
  fail = false;
  set: RtcSettings = { enabled: true, inHandshake: true, connectTimeoutMs: 2000 };
  created: FakeConnection[] = [];

  settings(): RtcSettings {
    return this.set;
  }

  create(): FakeConnection {
    const c = new FakeConnection(this);
    this.created.push(c);
    return c;
  }

  /** A feature that gives the agent this provider, as `@oneagento/network-webrtc` does. */
  feature(): Feature {
    return { name: 'fake-rtc', plugin: { name: 'fake-rtc', requires: ['p2p'], setup: (ctx) => ctx.services.provide(P2P_RTC, () => this) } };
  }
}
