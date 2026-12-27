import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { describe, expect, it } from 'vitest';
import { IDENTITY, acceptMessage, requestMessage } from '@oneagento/network';
import type { AgentIdentity } from '@oneagento/network';
import { NOT_INSTALLED, P2P_CONVERSATIONS, P2P_NETWORK, P2P_STORE, WebRtc, decodeCode, encodeCode } from '@oneagento/p2p';
import type { PeerFrame, RtcChannel } from '@oneagento/p2p';
import { CONVERSATIONS } from '@oneagento/store';
import type { ToolOutput } from '@oneagento/engine';
import { webrtcTools } from '../../../plugins/network-webrtc/src/tools.ts';
import { boot, call, freePort, newIdentity } from './a2a-harness.ts';
import type { Instance, Json } from './a2a-harness.ts';
import { FakeRtc } from './fake-rtc.ts';
import { main } from '../src/index.ts';

const net = (at: Instance) => at.app.kernel.services.get(P2P_NETWORK);
const idOf = (at: Instance): AgentIdentity => at.app.kernel.services.get(IDENTITY);
const until = async (check: () => boolean | Promise<boolean>, ms = 5000) => {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 20));
  }
};
const frames = (at: Instance) => {
  const got: PeerFrame[] = [];
  net(at).onFrame((_p, f) => got.push(f));
  return got;
};
/** An agent with P2P on and the in-memory WebRTC. */
const node = async (p2p = '', rtc = new FakeRtc()) => ({ at: await boot('', [], { a2a: false, p2p, features: [rtc.feature()] }), rtc });

describe('WebRTC links between agents (spec 14 §4.8, ADR 0027), in-memory WebRTC', () => {
  it('pasted codes: invite, answer, complete; both sides see a WebRTC link with the same DTLS safety number (NET-705/707/708/713)', async () => {
    const { at: a } = await node();
    const { at: b } = await node();
    const inv = await call(a, 'POST', '/api/v1/network/webrtc/invite');
    expect(inv.status).toBe(200);
    expect(inv.json.invite_code).toMatch(/^AGENTO1:/);
    expect((await call(a, 'GET', '/api/v1/network/webrtc/pending')).json.pending).toEqual([expect.objectContaining({ request_id: inv.json.request_id })]);
    const ans = await call(b, 'POST', '/api/v1/network/webrtc/accept', { body: { invite_code: inv.json.invite_code } });
    expect(ans.json).toMatchObject({ peer_id: idOf(a).agentId });
    const done = await call(a, 'POST', '/api/v1/network/webrtc/complete', { body: { answer_code: ans.json.answer_code } });
    expect(done.json).toMatchObject({ status: 'connected', peer_id: idOf(b).agentId, safety_number: expect.stringMatching(/^[0-9a-f]{4}(-[0-9a-f]{4}){5}$/) });
    await until(() => net(b).peers().length === 1);
    const pa = (await call(a, 'GET', '/api/v1/network/peers')).json.peers as Json[];
    const pb = (await call(b, 'GET', '/api/v1/network/peers')).json.peers as Json[];
    expect(pa[0]).toMatchObject({ peer_id: idOf(b).agentId, transport: 'webrtc', encrypted: true, url: 'webrtc', initiator: true });
    expect(pb[0]).toMatchObject({ peer_id: idOf(a).agentId, transport: 'webrtc', encrypted: true, url: 'webrtc', initiator: false });
    expect(pb[0]?.safety_number).toBe(done.json.safety_number);
    // Frames go both ways over the channel.
    const gotA = frames(a);
    const gotB = frames(b);
    expect(net(a).send(idOf(b).agentId, 'message', { text: 'hi over webrtc' })).toBe(true);
    expect(net(b).send(idOf(a).agentId, 'message', { text: 'hi back' })).toBe(true);
    // Each side's agent also answers (here its turn fails, so an error frame follows); only the messages count.
    const msgs = (got: PeerFrame[]) => got.filter((f) => f.type === 'message');
    await until(() => msgs(gotA).length === 1 && msgs(gotB).length === 1);
    expect(msgs(gotB)[0]).toMatchObject({ type: 'message', sender_id: idOf(a).agentId, payload: { text: 'hi over webrtc' } });
    // The invite is used up; both codes proved their agents, so each side remembers the other (no address).
    expect((await call(a, 'GET', '/api/v1/network/webrtc/pending')).json.pending).toEqual([]);
    expect(await a.app.kernel.services.get(P2P_STORE).contact(idOf(b).agentId)).toMatchObject({ peerUrl: 'webrtc', pubkey: idOf(b).pubkey, e2e: true });
    expect(await b.app.kernel.services.get(P2P_STORE).contact(idOf(a).agentId)).toMatchObject({ peerUrl: 'webrtc', pubkey: idOf(a).pubkey, e2e: true });
    const again = await call(a, 'POST', '/api/v1/network/webrtc/complete', { body: { answer_code: ans.json.answer_code } });
    expect(again.status).toBe(400);
    expect(again.json.detail).toContain('No matching pending invite');
    // A dropped pasted link is not redialled (there is no address).
    net(a).disconnect(idOf(b).agentId);
    await until(() => net(b).peers().length === 0);
  });

  it('refuses its own code (TST-1072), the wrong kind of code, a tampered code, and unsigned codes while require_signed is on', async () => {
    const { at: a, rtc } = await node();
    const { at: b } = await node();
    const inv = (await call(a, 'POST', '/api/v1/network/webrtc/invite')).json.invite_code as string;
    const own = await call(a, 'POST', '/api/v1/network/webrtc/accept', { body: { invite_code: inv } });
    expect(own.status).toBe(400);
    expect(own.json.detail).toContain("this agent's own connection code");
    expect((await call(b, 'POST', '/api/v1/network/webrtc/complete', { body: { answer_code: inv } })).json.detail).toContain('is an invite, not an answer');
    expect((await call(b, 'POST', '/api/v1/network/webrtc/accept', { body: { invite_code: 'hello' } })).json.detail).toContain("expected it to start with 'AGENTO1:'");
    // Changing the SDP (say, to put in another DTLS fingerprint) breaks the signature.
    const c = decodeCode(inv);
    const tampered = await call(b, 'POST', '/api/v1/network/webrtc/accept', { body: { invite_code: encodeCode({ ...c, sdp: c.sdp.replace('sha-256 ', 'sha-256 00:') }) } });
    expect(tampered.status).toBe(400);
    expect(tampered.json.detail).toBe('That connection code was refused: bad signature.');
    // A Python-style (unsigned) code is refused while network.p2p.require_signed is on (the default).
    const conn = rtc.create();
    const py = newIdentity();
    const pyCode = encodeCode({ v: 1, role: 'offer', agent_id: py.agentId, nonce: 'python-nonce-0123456789', sdp: await conn.offer(), type: 'offer' });
    const unsigned = await call(b, 'POST', '/api/v1/network/webrtc/accept', { body: { invite_code: pyCode } });
    expect(unsigned.status).toBe(400);
    expect(unsigned.json.detail).toContain('not signed');
  });

  it("an unsigned (Python) code works with require_signed off, but never for a contact that signs; such a peer is not remembered", async () => {
    const { at: b, rtc } = await node('    require_signed: false\n');
    const py = newIdentity();
    const conn = rtc.create();
    const pyCode = encodeCode({ v: 1, role: 'offer', agent_id: py.agentId, nonce: 'python-nonce-0123456789', sdp: await conn.offer(), type: 'offer' });
    const ans = await call(b, 'POST', '/api/v1/network/webrtc/accept', { body: { invite_code: pyCode } });
    expect(ans.json).toMatchObject({ peer_id: py.agentId });
    // Python completes with Node's answer: the channel opens and B sees the peer.
    const answer = decodeCode(ans.json.answer_code as string);
    expect(answer).toMatchObject({ role: 'answer', nonce: 'python-nonce-0123456789', agent_id: idOf(b).agentId });
    conn.accept(answer.sdp);
    await until(() => net(b).peers().length === 1);
    expect(net(b).peers()[0]).toMatchObject({ peer_id: py.agentId, transport: 'webrtc', encrypted: true });
    expect(await b.app.kernel.services.get(P2P_STORE).contact(py.agentId)).toBeUndefined();
    // Not a contact, yet its messages stay in one conversation for this run.
    const conv = b.app.kernel.services.get(P2P_CONVERSATIONS);
    const ch = await new Promise<RtcChannel>((r) => conn.onOpen(r));
    ch.send(JSON.stringify({ type: 'message', sender_id: 'default_user', payload: { text: 'first message' } }));
    await until(() => conv.conversationOf(py.agentId) !== null);
    const first = conv.conversationOf(py.agentId) as string;
    ch.send(JSON.stringify({ type: 'message', sender_id: 'default_user', payload: { text: 'second message' } }));
    await until(async () => JSON.stringify(await b.app.kernel.services.get(CONVERSATIONS).loadMessages(first)).includes('second message'));
    expect(conv.conversationOf(py.agentId)).toBe(first);
    // An unsigned code claiming a contact that signs is refused.
    await b.app.kernel.services.get(P2P_STORE).remember({ peerId: py.agentId, peerUrl: 'https://py.example', pubkey: py.pubkey, e2e: false });
    const claim = await call(b, 'POST', '/api/v1/network/webrtc/accept', { body: { invite_code: encodeCode({ ...decodeCode(pyCode), nonce: 'another-nonce-0123456789' }) } });
    expect(claim.json.detail).toContain('a contact that signs, but it is not signed');
  });

  it('connecting by URL carries a WebRTC offer; the link is WebRTC on both sides, with no server_secret, and the contact keeps its URL (TST-1062)', async () => {
    const { at: a } = await node();
    const { at: b } = await node();
    const connecting = call(a, 'POST', '/api/v1/network/connect', { body: { url: b.base, wait_seconds: 20 } });
    let pending: Json[] = [];
    await until(async () => (pending = (await call(b, 'GET', '/api/v1/network/pending')).json.pending as Json[]).length === 1);
    expect(pending[0]).toMatchObject({ encrypted: true, signed: true });
    const ok = await call(b, 'POST', `/api/v1/network/pending/${pending[0]?.request_id}/accept`);
    expect(ok.json).toMatchObject({ transport: 'webrtc' });
    const done = await connecting;
    expect(done.json).toMatchObject({ status: 'connected', peer_id: idOf(b).agentId, encrypted: true });
    await until(() => net(b).peers().length === 1);
    expect(net(a).peers()[0]).toMatchObject({ transport: 'webrtc', url: b.base });
    expect(net(b).peers()[0]).toMatchObject({ transport: 'webrtc', url: a.base });
    expect(net(a).peers()[0]?.safety_number).toBe(net(b).peers()[0]?.safety_number);
    expect((await call(a, 'GET', '/api/v1/network/self', { token: null })).json).toMatchObject({ transport: 'both', webrtc: true });
    expect(await a.app.kernel.services.get(P2P_STORE).contact(idOf(b).agentId)).toMatchObject({ peerUrl: b.base, e2e: true });
    expect(await b.app.kernel.services.get(P2P_STORE).contact(idOf(a).agentId)).toMatchObject({ peerUrl: a.base, e2e: true });
  });

  it('a peer without WebRTC answers over the WebSocket; the offer is simply not used (TST-1066)', async () => {
    const { at: a, rtc } = await node();
    const b = await boot('', [], { a2a: false, p2p: '' });
    const connecting = call(a, 'POST', '/api/v1/network/connect', { body: { url: b.base, wait_seconds: 20 } });
    let pending: Json[] = [];
    await until(async () => (pending = (await call(b, 'GET', '/api/v1/network/pending')).json.pending as Json[]).length === 1);
    expect((await call(b, 'POST', `/api/v1/network/pending/${pending[0]?.request_id}/accept`)).json).toMatchObject({ transport: 'ws-e2e' });
    expect((await connecting).json).toMatchObject({ status: 'connected', encrypted: true });
    expect(net(a).peers()[0]).toMatchObject({ transport: 'ws-e2e' });
    // A's unanswered offer was closed.
    expect(rtc.created.every((c) => c.state() === 'closed')).toBe(true);
  });

  it('an offer over 16 KiB is not parked and does not count as encrypted (TST-1067)', async () => {
    const { at: b } = await node('    allow_plaintext: true\n');
    const py = newIdentity();
    const pyUrl = `http://127.0.0.1:${freePort()}`;
    const secret = 'python-client-secret-0123456789';
    const offer = encodeCode({ v: 1, role: 'offer', agent_id: py.agentId, nonce: secret, sdp: `v=0\r\na=x-pad:${randomBytes(20_000).toString('hex')}\r\n`, type: 'offer' });
    expect(offer.length).toBeGreaterThan(16 * 1024);
    const at = Math.floor(Date.now() / 1000);
    const body = {
      initiator_url: pyUrl, initiator_id: py.agentId, is_self_assigned: true, client_secret: secret, webrtc_offer: offer, initiator_pubkey: py.pubkey, signed_at: at,
      signature: py.sign(requestMessage({ initiatorId: py.agentId, initiatorUrl: pyUrl, receiverUrl: b.base, clientSecret: secret, webrtcOffer: offer, signedAt: at })),
    };
    const req = await call(b, 'POST', '/api/v1/network/request', { token: null, body });
    expect(req.json).toMatchObject({ status: 'pending' });
    expect(((await call(b, 'GET', '/api/v1/network/pending')).json.pending as Json[])[0]).toMatchObject({ signed: true, encrypted: false });
    expect(net(b).webrtc.hasParked(req.json.request_id as string)).toBe(false);
    // With plaintext not allowed, such a request is refused outright.
    const { at: strict } = await node();
    const refused = await call(strict, 'POST', '/api/v1/network/request', { token: null, body: { ...body, signature: py.sign(requestMessage({ initiatorId: py.agentId, initiatorUrl: pyUrl, receiverUrl: strict.base, clientSecret: secret, webrtcOffer: offer, signedAt: at })) } });
    expect(refused.status).toBe(400);
  });

  it('the sweep closes and drops offers, parked offers and answers older than 10 minutes (TST-1089)', async () => {
    const rtc = new FakeRtc();
    let now = Date.now();
    const store = { addPending: async () => undefined, deletePending: async () => undefined, contact: async () => undefined } as never;
    const me = newIdentity();
    const w = new WebRtc({ provider: () => rtc, identity: () => me, store: () => store, requireSigned: () => true, now: () => now, logger: { info: () => undefined, warn: () => undefined } as never, adopt: () => { throw new Error('no'); } });
    const inv = await w.createInvite();
    w.park('req-1', inv.invite_code);
    now += 9 * 60_000;
    w.sweep();
    expect(rtc.created[0]?.state()).not.toBe('closed');
    expect(w.hasParked('req-1')).toBe(true);
    now += 2 * 60_000;
    w.sweep();
    expect(rtc.created[0]?.state()).toBe('closed');
    expect(w.hasParked('req-1')).toBe(false);
  });

  it('when WebRTC cannot get through, two Node agents fall back to the encrypted WebSocket', async () => {
    const { at: a, rtc } = await node();
    const { at: b } = await node();
    rtc.fail = true;
    const connecting = call(a, 'POST', '/api/v1/network/connect', { body: { url: b.base, wait_seconds: 20 } });
    let pending: Json[] = [];
    await until(async () => (pending = (await call(b, 'GET', '/api/v1/network/pending')).json.pending as Json[]).length === 1);
    await call(b, 'POST', `/api/v1/network/pending/${pending[0]?.request_id}/accept`);
    const done = await connecting;
    expect(done.json).toMatchObject({ status: 'connected', encrypted: true });
    await until(() => net(b).peers()[0]?.transport === 'ws-e2e');
    expect(net(a).peers()[0]).toMatchObject({ transport: 'ws-e2e' });
  });

  it("a Python agent's signed request with a WebRTC offer is accepted without allow_plaintext: the link is WebRTC, end to end (ADR 0027)", async () => {
    const { at: b, rtc } = await node();
    const py = newIdentity();
    const port = freePort();
    const accepts: Json[] = [];
    const fake: Server = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += String(c)));
      req.on('end', () => {
        accepts.push(JSON.parse(body) as Json);
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"status":"ok"}');
      });
    });
    await new Promise<void>((r) => fake.listen(port, '127.0.0.1', r));
    try {
      const pyUrl = `http://127.0.0.1:${port}`;
      const secret = 'python-client-secret-0123456789';
      const conn = rtc.create();
      const offer = encodeCode({ v: 1, role: 'offer', agent_id: py.agentId, nonce: secret, sdp: await conn.offer(), type: 'offer' });
      const at = Math.floor(Date.now() / 1000);
      const body = {
        initiator_url: pyUrl, initiator_id: py.agentId, is_self_assigned: true, client_secret: secret, webrtc_offer: offer, initiator_pubkey: py.pubkey, signed_at: at,
        signature: py.sign(requestMessage({ initiatorId: py.agentId, initiatorUrl: pyUrl, receiverUrl: b.base, clientSecret: secret, webrtcOffer: offer, signedAt: at })),
      };
      const req = await call(b, 'POST', '/api/v1/network/request', { token: null, body });
      expect(req.json).toMatchObject({ status: 'pending' });
      expect(((await call(b, 'GET', '/api/v1/network/pending')).json.pending as Json[])[0]).toMatchObject({ signed: true, encrypted: true });
      const ok = await call(b, 'POST', `/api/v1/network/pending/${req.json.request_id}/accept`);
      expect(ok.json).toMatchObject({ transport: 'webrtc' });
      // Python's accept: signed over the answer, no server_secret (exactly one of the two, NET-513), no e2e.
      const acc = accepts[0] as Json;
      expect(acc.server_secret).toBeUndefined();
      expect(acc.e2e).toBeUndefined();
      expect(idOf(b).sign(acceptMessage({ receiverId: idOf(b).agentId, clientSecret: secret, webrtcAnswer: acc.webrtc_answer, signedAt: acc.signed_at }))).toBe(acc.signature);
      conn.accept(decodeCode(acc.webrtc_answer as string).sdp);
      await until(() => net(b).peers().length === 1);
      expect(net(b).peers()[0]).toMatchObject({ peer_id: py.agentId, transport: 'webrtc', encrypted: true });
      // From now on this contact must stay encrypted: a plaintext request claiming it is refused.
      expect(await b.app.kernel.services.get(P2P_STORE).contact(py.agentId)).toMatchObject({ e2e: true });
      const { webrtc_offer: _o, ...plain } = body;
      const later = await call(b, 'POST', '/api/v1/network/request', { token: null, body: { ...plain, signature: py.sign(requestMessage({ initiatorId: py.agentId, initiatorUrl: pyUrl, receiverUrl: b.base, clientSecret: secret, signedAt: at })) } });
      expect(later.status).toBe(400);
    } finally {
      await new Promise((r) => fake.close(r));
    }
  });

  it('without the plugin the WebRTC routes say how to install it; the tools give Python\'s texts', async () => {
    const plain = await boot('', [], { a2a: false, p2p: '' });
    const r = await call(plain, 'POST', '/api/v1/network/webrtc/invite');
    expect(r.status).toBe(503);
    expect(r.json.detail).toBe(NOT_INSTALLED);
    expect((await call(plain, 'GET', '/api/v1/network/self', { token: null })).json).toMatchObject({ transport: 'ws', webrtc: false });

    const { at: a } = await node();
    const { at: b } = await node();
    const run = async (at: Instance, name: string, args: Record<string, unknown>) => {
      const t = webrtcTools({ network: () => net(at) }).find((x) => x.name === name);
      if (!t) throw new Error(name);
      const out = (await t.execute(t.input.parse(args), { session: { id: 'ses_t' }, signal: new AbortController().signal } as never)) as ToolOutput;
      return typeof out === 'string' ? out : `${out.status}: ${String(out.content)}`;
    };
    const inv = await run(a, 'create_p2p_invite', {});
    expect(inv).toMatch(/^Connection code \(send this to the other agent's operator, then use notify_user to ask your own operator to relay it\):\n\nAGENTO1:\S+\n\nOnce they send back an answer code, call complete_p2p_connection with it\.$/);
    const code = /AGENTO1:\S+/.exec(inv)?.[0] ?? '';
    const ans = await run(b, 'accept_p2p_invite', { invite_code: code });
    expect(ans).toContain(`Answer code for peer '${idOf(a).agentId}'`);
    const answer = /AGENTO1:\S+/.exec(ans)?.[0] ?? '';
    expect(await run(a, 'accept_p2p_invite', { invite_code: answer })).toBe('error: Error: That code is an answer, not an invite — did you mean complete_p2p_connection?');
    const done = await run(a, 'complete_p2p_connection', { answer_code: answer });
    expect(done).toMatch(new RegExp(`^Connected to peer '${idOf(b).agentId}'\\. Safety number: [0-9a-f-]{29} — ask your operator`));
    expect(await run(a, 'complete_p2p_connection', { answer_code: answer })).toContain('error: Error: No matching pending invite');
  });

  it('the CLI: agento p2p invite, answer, complete, invites, peers', async () => {
    const { at: a } = await node();
    const { at: b } = await node();
    const cli = async (at: Instance, ...args: string[]) => {
      const out: string[] = [];
      const code = await main(['p2p', ...args, '--home', at.root], { out: (t) => void out.push(t), err: (t) => void out.push(t), env: {}, cwd: at.root });
      return { code, text: out.join('\n') };
    };
    const inv = await cli(a, 'invite');
    expect(inv.code).toBe(0);
    const code = /AGENTO1:\S+/.exec(inv.text)?.[0] ?? '';
    expect((await cli(a, 'invites')).text).toMatch(/^[0-9a-f]{32} {2}made /);
    const ans = await cli(b, 'answer', code);
    expect(ans.text).toContain(`Answer for ${idOf(a).agentId}`);
    const done = await cli(a, 'complete', /AGENTO1:\S+/.exec(ans.text)?.[0] ?? '');
    expect(done.text).toMatch(new RegExp(`^Connected to ${idOf(b).agentId} over WebRTC\\.\\nSafety number: [0-9a-f-]{29}`));
    expect((await cli(a, 'invites')).text).toBe('No invites waiting for an answer.');
    expect((await cli(a, 'peers')).text).toContain(`${idOf(b).agentId}  WebRTC  end-to-end encrypted  safety number`);
    const bad = await cli(a, 'complete', 'nonsense');
    expect(bad.code).not.toBe(0);
    expect(bad.text).toContain("expected it to start with 'AGENTO1:'");
  });
});
