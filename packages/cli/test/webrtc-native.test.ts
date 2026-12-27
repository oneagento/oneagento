import { describe, expect, it } from 'vitest';
import { IDENTITY } from '@oneagento/network';
import type { AgentIdentity } from '@oneagento/network';
import { P2P_NETWORK } from '@oneagento/p2p';
import type { PeerFrame } from '@oneagento/p2p';
import type { ScriptStep } from '@oneagento/testkit';
import { webrtcFeature } from '../../../plugins/network-webrtc/src/index.ts';
import { boot, call } from './a2a-harness.ts';
import type { Instance, Json } from './a2a-harness.ts';

const net = (at: Instance) => at.app.kernel.services.get(P2P_NETWORK);
const idOf = (at: Instance): AgentIdentity => at.app.kernel.services.get(IDENTITY);
const until = async (check: () => boolean | Promise<boolean>, ms = 15_000) => {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 25));
  }
};
const messages = (at: Instance) => {
  const got: string[] = [];
  net(at).onFrame((_p, f: PeerFrame) => {
    if (f.type === 'message') got.push(String(f.payload.text));
  });
  return got;
};
// Local addresses only: no STUN server is asked (and nothing leaves this computer).
const node = (script: ScriptStep[] = []) => boot('', script, { a2a: false, p2p: '', yaml: 'webrtc:\n  ice_servers: []\n', features: [webrtcFeature()] });

describe('@oneagento/network-webrtc over real node-datachannel (P7-08, ADR 0027)', () => {
  it('pasted codes open a real data channel; the pending invite is listed; a message is answered by the other agent over it (TST-1088)', { timeout: 60_000 }, async () => {
    const a = await node();
    const b = await node([{ text: 'pong from B' }]);
    const inv = await call(a, 'POST', '/api/v1/network/webrtc/invite');
    expect(inv.status).toBe(200);
    expect((await call(a, 'GET', '/api/v1/network/webrtc/pending')).json.pending).toEqual([expect.objectContaining({ request_id: inv.json.request_id, role: 'outbound', status: 'pending', peer_url: 'webrtc' })]);
    const ans = await call(b, 'POST', '/api/v1/network/webrtc/accept', { body: { invite_code: inv.json.invite_code } });
    expect(ans.status).toBe(200);
    const done = await call(a, 'POST', '/api/v1/network/webrtc/complete', { body: { answer_code: ans.json.answer_code } });
    expect(done.json).toMatchObject({ status: 'connected', peer_id: idOf(b).agentId });
    await until(() => net(b).peers().length === 1);
    expect(net(b).peers()[0]).toMatchObject({ transport: 'webrtc', encrypted: true, safety_number: done.json.safety_number });
    // A real DTLS fingerprint went into the safety number: both SDPs carried one.
    const gotA = messages(a);
    net(a).send(idOf(b).agentId, 'message', { text: 'ping from A — ünïcode' });
    await until(() => gotA.length === 1);
    expect(gotA).toEqual(['pong from B']);
  });

  it('connecting by URL uses WebRTC when both agents have it', { timeout: 60_000 }, async () => {
    const a = await node();
    const b = await node();
    const connecting = call(a, 'POST', '/api/v1/network/connect', { body: { url: b.base, wait_seconds: 30 } });
    let pending: Json[] = [];
    await until(async () => (pending = (await call(b, 'GET', '/api/v1/network/pending')).json.pending as Json[]).length === 1);
    expect((await call(b, 'POST', `/api/v1/network/pending/${pending[0]?.request_id}/accept`)).json).toMatchObject({ transport: 'webrtc' });
    expect((await connecting).json).toMatchObject({ status: 'connected', encrypted: true });
    await until(() => net(b).peers().length === 1);
    expect(net(a).peers()[0]).toMatchObject({ transport: 'webrtc' });
    expect(net(a).peers()[0]?.safety_number).toBe(net(b).peers()[0]?.safety_number);
    // Closing ends the link on the other side too.
    net(a).disconnect(idOf(b).agentId);
    await until(() => net(b).peers().length === 0);
  });
});
