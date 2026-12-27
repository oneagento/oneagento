import { createRequire } from 'node:module';
import { afterAll, describe, expect, it } from 'vitest';
import { dtlsSafetyNumber } from '@oneagento/p2p';
import type { RtcChannel } from '@oneagento/p2p';
import { NdcConnection, iceServers } from '../src/datachannel.ts';
import type { NdcLibrary } from '../src/datachannel.ts';

const lib = createRequire(import.meta.url)('node-datachannel') as NdcLibrary;
afterAll(() => lib.cleanup());

describe('ICE servers (NET-703)', () => {
  it('passes STUN addresses through and turns the TURN relay into an object, so its password is not in a URL', () => {
    expect(iceServers({ ice_servers: ['stun:stun.example:3478'] })).toEqual(['stun:stun.example:3478']);
    expect(iceServers({ ice_servers: [], turn_url: 'turn:relay.example:3478', turn_username: 'u', turn_credential: 'p' }))
      .toEqual([{ hostname: 'relay.example', port: 3478, relayType: 'TurnUdp', username: 'u', password: 'p' }]);
    expect(iceServers({ ice_servers: [], turn_url: 'turn:relay.example?transport=tcp' })).toEqual([{ hostname: 'relay.example', port: 3478, relayType: 'TurnTcp' }]);
    expect(iceServers({ ice_servers: [], turn_url: 'turns:relay.example' })).toEqual([{ hostname: 'relay.example', port: 5349, relayType: 'TurnTls' }]);
    expect(() => iceServers({ ice_servers: [], turn_url: 'https://relay.example' })).toThrow('webrtc.turn_url is not a TURN address');
  });
});

describe('NdcConnection over node-datachannel', () => {
  it('offer and answer carry every candidate (non-trickle); the channel opens on both sides and carries text', { timeout: 30_000 }, async () => {
    const closed: NdcConnection[] = [];
    const a = new NdcConnection(lib, [], (c) => closed.push(c));
    const b = new NdcConnection(lib, [], (c) => closed.push(c));
    const opened = (c: NdcConnection) => new Promise<RtcChannel>((r) => c.onOpen(r));
    const offer = await a.offer();
    expect(offer).toMatch(/a=candidate:/);
    expect(offer).toMatch(/a=fingerprint:sha-256 /);
    const answer = await b.answer(offer);
    expect(answer).toMatch(/a=candidate:/);
    const [ca, cb] = [opened(a), opened(b)];
    a.accept(answer);
    const [chA, chB] = await Promise.all([ca, cb]);
    expect(dtlsSafetyNumber(a.localSdp(), a.remoteSdp())).toBe(dtlsSafetyNumber(b.localSdp(), b.remoteSdp()));
    const got = new Promise<string>((r) => chB.onMessage(r));
    chA.send('héllo');
    expect(await got).toBe('héllo');
    const ended = new Promise<void>((r) => chB.onClose(r));
    a.close();
    await ended;
    b.close();
    expect(closed).toContain(a);
    expect(a.state()).toBe('closed');
  });
});
