import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stringify } from 'yaml';
import type { Server } from 'node:http';
import { describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { CONFIG } from '@oneagento/config';
import { AgentIdentity, IDENTITY, acceptMessage, requestMessage, signRoster } from '@oneagento/network';
import { FAILED_TEXT, P2P_CONVERSATIONS, P2P_NETWORK, P2P_PROMPT, P2P_STORE, labelled } from '@oneagento/p2p';
import { LLM } from '@oneagento/llm';
import type { FakeLlm, ScriptStep } from '@oneagento/testkit';
import { CONVERSATIONS } from '@oneagento/store';
import { TOOLS } from '@oneagento/engine';
import type { ToolOutput } from '@oneagento/engine';
import { main } from '../src/index.ts';
import type { PeerFrame } from '@oneagento/p2p';
import { boot, call, freePort, newIdentity } from './a2a-harness.ts';
import type { Instance, Json } from './a2a-harness.ts';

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
  const got: { peer: string; frame: PeerFrame }[] = [];
  net(at).onFrame((peer, frame) => got.push({ peer: peer.peerId, frame }));
  return got;
};
const node = (p2p = '') => boot('', [], { a2a: false, p2p });

/** A request as a Python AgentO sends it: signed, no `e2e` (wire v1). */
function pythonRequest(identity: AgentIdentity, initiatorUrl: string, receiverUrl: string, secret = 'python-client-secret-0123456789', at = Math.floor(Date.now() / 1000)) {
  return {
    initiator_url: initiatorUrl, initiator_id: identity.agentId, is_self_assigned: true, client_secret: secret, initiator_pubkey: identity.pubkey, signed_at: at,
    signature: identity.sign(requestMessage({ initiatorId: identity.agentId, initiatorUrl, receiverUrl, clientSecret: secret, signedAt: at })),
  };
}

describe('P2P handshake and sockets (spec 14 §4.6/4.7, ADR 0019)', () => {
  it('a stranger waits for the operator; once accepted both sides talk end to end encrypted (TST-1064)', async () => {
    const a = await node();
    const b = await node();
    const gotB = frames(b);
    const gotA = frames(a);
    const connecting = call(a, 'POST', '/api/v1/network/connect', { body: { url: b.base, wait_seconds: 20 } });
    let pending: Json[] = [];
    await until(async () => (pending = (await call(b, 'GET', '/api/v1/network/pending')).json.pending as Json[]).length === 1);
    expect(pending[0]).toMatchObject({ role: 'inbound', status: 'pending', is_self_assigned: false, peer_id: idOf(a).agentId, peer_url: a.base, signed: true, encrypted: true });
    const ok = await call(b, 'POST', `/api/v1/network/pending/${pending[0]?.request_id}/accept`);
    expect(ok.json).toMatchObject({ peer_id: idOf(a).agentId, transport: 'ws-e2e' });
    const done = await connecting;
    expect(done.status).toBe(200);
    expect(done.json).toMatchObject({ status: 'connected', peer_id: idOf(b).agentId, encrypted: true });
    await until(() => net(b).peers().length === 1);
    const pa = (await call(a, 'GET', '/api/v1/network/peers')).json.peers as Json[];
    const pb = (await call(b, 'GET', '/api/v1/network/peers')).json.peers as Json[];
    expect(pa[0]).toMatchObject({ peer_id: idOf(b).agentId, transport: 'ws-e2e', encrypted: true, initiator: true });
    expect(pb[0]).toMatchObject({ peer_id: idOf(a).agentId, transport: 'ws-e2e', encrypted: true, initiator: false });
    // NET-604: both read the same safety number.
    expect(pa[0]?.safety_number).toMatch(/^\d{5}( \d{5}){4}$/);
    expect(pa[0]?.safety_number).toBe(pb[0]?.safety_number);
    expect((await call(b, 'GET', '/api/v1/network/pending')).json.pending).toEqual([]);
    // TST-1052: signed and checked both ways; each side keeps the other's verified key.
    expect((await a.app.kernel.services.get(P2P_STORE).contact(idOf(b).agentId))?.pubkey).toBe(idOf(b).pubkey);
    expect((await b.app.kernel.services.get(P2P_STORE).contact(idOf(a).agentId))?.pubkey).toBe(idOf(a).pubkey);

    expect(net(a).send(idOf(b).agentId, 'message', { text: 'héllo from A' })).toBe(true);
    expect(net(b).send(idOf(a).agentId, 'message', { text: 'hi from B' })).toBe(true);
    // Each side's message also starts a turn there (no model reply scripted, so it fails): look for the frames sent here.
    await until(() => gotB.some((g) => g.frame.payload.text === 'héllo from A') && gotA.some((g) => g.frame.payload.text === 'hi from B'));
    // D19: sender_id is the agent id.
    expect(gotB[0]).toMatchObject({ peer: idOf(a).agentId, frame: { type: 'message', sender_id: idOf(a).agentId, payload: { text: 'héllo from A' } } });
    expect(gotA.find((g) => g.frame.type === 'message')?.frame.payload).toEqual({ text: 'hi from B' });
  });

  it('after a drop the initiator does a fresh handshake as a known contact, accepted at once (D14, TST-1063)', async () => {
    // Both agents' logs go into the failure message: this test once failed only on CI (#63).
    const logsA: Record<string, unknown>[] = [];
    const logsB: Record<string, unknown>[] = [];
    const a = await boot('', [], { a2a: false, p2p: '', logs: logsA });
    const b = await boot('', [], { a2a: false, p2p: '', logs: logsB });
    const connecting = call(a, 'POST', '/api/v1/network/connect', { body: { url: b.base } });
    await until(async () => ((await call(b, 'GET', '/api/v1/network/pending')).json.pending as Json[]).length === 1);
    const [p] = (await call(b, 'GET', '/api/v1/network/pending')).json.pending as Json[];
    await call(b, 'POST', `/api/v1/network/pending/${p?.request_id}/accept`);
    expect((await connecting).status).toBe(200);
    await until(() => net(b).peers().length === 1);
    const before = net(a).peers()[0]?.connected_at;
    expect(before).toBeDefined();
    // B drops the socket; A redials, and B lets its known contact straight back in. Both sides must
    // have the new link: B adopts the socket a moment before A sees it open.
    net(b).disconnect(idOf(a).agentId);
    const relinked = () => net(b).peers().length === 1 && net(a).peers().length === 1 && net(a).peers()[0]?.connected_at !== before;
    await until(relinked, 8000).catch(() => undefined);
    const p2p = (name: string, logs: Record<string, unknown>[]) => logs.filter((r) => /P2P|WebRTC|peer/i.test(String(r.msg))).map((r) => `${name} ${JSON.stringify(r)}`);
    expect(relinked(), `not relinked; A peers ${net(a).peers().length}, B peers ${net(b).peers().length}; logs:\n${[...p2p('A', logsA), ...p2p('B', logsB)].join('\n')}`).toBe(true);
    expect(net(a).peers()[0]).toMatchObject({ peer_id: idOf(b).agentId, encrypted: true });
    expect((await call(b, 'GET', '/api/v1/network/pending')).json.pending).toEqual([]);
    const got = frames(b);
    net(a).send(idOf(b).agentId, 'message', { text: 'still here' });
    await until(() => got.length === 1);
  });

  it('the receiver saves the contact before its accept goes out, so a link that drops at once comes straight back (#63)', async () => {
    const a = await node();
    const b = await node();
    // The initiator dials as soon as it has the accept; a drop at that moment must find A already a contact of B.
    const accept = net(a).receiveAccept.bind(net(a));
    let knownAtAccept: unknown = 'not called';
    net(a).receiveAccept = async (body) => {
      knownAtAccept = await b.app.kernel.services.get(P2P_STORE).contact(idOf(a).agentId);
      return accept(body);
    };
    const connecting = call(a, 'POST', '/api/v1/network/connect', { body: { url: b.base } });
    await until(async () => ((await call(b, 'GET', '/api/v1/network/pending')).json.pending as Json[]).length === 1);
    const [p] = (await call(b, 'GET', '/api/v1/network/pending')).json.pending as Json[];
    await call(b, 'POST', `/api/v1/network/pending/${p?.request_id}/accept`);
    expect((await connecting).status).toBe(200);
    expect(knownAtAccept).toMatchObject({ peerId: idOf(a).agentId, pubkey: idOf(a).pubkey, e2e: true });
  });

  it('an accept that cannot reach the initiator does not leave a new contact behind (#63)', async () => {
    const a = await node();
    const b = await node();
    const connecting = call(a, 'POST', '/api/v1/network/connect', { body: { url: b.base } });
    await until(async () => ((await call(b, 'GET', '/api/v1/network/pending')).json.pending as Json[]).length === 1);
    const [p] = (await call(b, 'GET', '/api/v1/network/pending')).json.pending as Json[];
    net(a).receiveAccept = () => Promise.reject(new Error('down'));
    const res = await call(b, 'POST', `/api/v1/network/pending/${p?.request_id}/accept`);
    expect(res.status).toBe(502);
    expect(await b.app.kernel.services.get(P2P_STORE).contact(idOf(a).agentId)).toBeUndefined();
    // The request is back with the operator.
    expect(((await call(b, 'GET', '/api/v1/network/pending')).json.pending as Json[]).length).toBe(1);
    await a.app.stop();
    await connecting.catch(() => undefined);
  });

  it('a forgotten contact is disconnected and must be accepted again; its next conversation is a new one', async () => {
    const a = await node();
    const b = await node();
    const connecting = call(a, 'POST', '/api/v1/network/connect', { body: { url: b.base } });
    await until(async () => ((await call(b, 'GET', '/api/v1/network/pending')).json.pending as Json[]).length === 1);
    const [p] = (await call(b, 'GET', '/api/v1/network/pending')).json.pending as Json[];
    await call(b, 'POST', `/api/v1/network/pending/${p?.request_id}/accept`);
    expect((await connecting).status).toBe(200);
    await until(() => net(b).peers().length === 1);
    const A = idOf(a).agentId;
    // A message makes B's conversation with A.
    net(a).send(idOf(b).agentId, 'message', { text: 'hello' });
    await until(() => b.app.kernel.services.get(P2P_CONVERSATIONS).conversationOf(A) !== null);
    const gone = await call(b, 'DELETE', `/api/v1/network/contacts/${A}`);
    expect(gone.json).toEqual({ peer_id: A, status: 'forgotten' });
    expect(await b.app.kernel.services.get(P2P_STORE).contact(A)).toBeUndefined();
    // A redials, but B no longer knows it: the request waits for the operator.
    await until(async () => ((await call(b, 'GET', '/api/v1/network/pending')).json.pending as Json[]).length === 1, 8000);
    expect(net(b).peers()).toEqual([]);
    expect(b.app.kernel.services.get(P2P_CONVERSATIONS).conversationOf(A)).toBeNull();
    expect((await call(b, 'DELETE', '/api/v1/network/contacts/nobody')).status).toBe(404);
  });

  it('refuses plaintext and unsigned requests by default, and a plaintext request claiming an E2E contact (TST-1055)', async () => {
    const b = await node();
    const py = newIdentity();
    const plain = await call(b, 'POST', '/api/v1/network/request', { token: null, body: pythonRequest(py, 'http://127.0.0.1:9', b.base) });
    expect(plain.status).toBe(400);
    expect(plain.json.detail).toContain('only accepts end-to-end encrypted');
    const { signature: _s, initiator_pubkey: _k, signed_at: _t, ...unsigned } = pythonRequest(py, 'http://127.0.0.1:9', b.base);
    const r = await call(b, 'POST', '/api/v1/network/request', { token: null, body: unsigned });
    expect(r.status).toBe(400);
    expect(r.json.detail).toBe('Connection request rejected: unsigned.');
    // Signed for another receiver address: the signature does not match this one.
    const elsewhere = await call(b, 'POST', '/api/v1/network/request', { token: null, body: pythonRequest(py, 'http://127.0.0.1:9', 'https://other.example') });
    expect(elsewhere.json.detail).toBe('Connection request rejected: bad signature.');
  });

  it('a pinned E2E contact cannot be downgraded to plaintext, even with allow_plaintext', async () => {
    const a = await node();
    const b = await node('    allow_plaintext: true\n');
    const connecting = call(a, 'POST', '/api/v1/network/connect', { body: { url: b.base } });
    await until(async () => ((await call(b, 'GET', '/api/v1/network/pending')).json.pending as Json[]).length === 1);
    const [p] = (await call(b, 'GET', '/api/v1/network/pending')).json.pending as Json[];
    await call(b, 'POST', `/api/v1/network/pending/${p?.request_id}/accept`);
    expect((await connecting).status).toBe(200);
    // Someone with A's key (or A, downgraded) asks again without E2E.
    const r = await call(b, 'POST', '/api/v1/network/request', { token: null, body: pythonRequest(idOf(a), a.base, b.base) });
    expect(r.status).toBe(400);
    expect(r.json.detail).toContain('used end-to-end encryption before');
  });

  it('a Python-style plaintext peer works only with allow_plaintext, over the server_secret socket (NET-513/518, TST-1052)', async () => {
    const b = await node('    allow_plaintext: true\n');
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
      const req = await call(b, 'POST', '/api/v1/network/request', { token: null, body: pythonRequest(py, pyUrl, b.base) });
      expect(req.json).toMatchObject({ status: 'pending' });
      const pend = (await call(b, 'GET', '/api/v1/network/pending')).json.pending as Json[];
      expect(pend[0]).toMatchObject({ signed: true, encrypted: false });
      const ok = await call(b, 'POST', `/api/v1/network/pending/${req.json.request_id}/accept`);
      expect(ok.json).toMatchObject({ transport: 'ws' });
      // The accept is what Python checks: NET-405 signed, with a server_secret and no e2e.
      const acc = accepts[0] as Json;
      expect(acc).toMatchObject({ receiver_id: idOf(b).agentId, client_secret: 'python-client-secret-0123456789', status: 'accepted', receiver_pubkey: idOf(b).pubkey });
      expect(acc.e2e).toBeUndefined();
      expect(idOf(b).sign(acceptMessage({ receiverId: idOf(b).agentId, clientSecret: acc.client_secret, serverSecret: acc.server_secret, signedAt: acc.signed_at }))).toBe(acc.signature);
      // Wrong token first: refused before the upgrade.
      const wsUrl = `${b.base.replace('http', 'ws')}/api/v1/network/ws/${py.agentId}`;
      const bad = new WebSocket(wsUrl, { headers: { authorization: 'Bearer nope' } });
      const status = await new Promise<number>((r) => bad.on('unexpected-response', (_q, res) => r(res.statusCode ?? 0)).on('error', () => undefined));
      expect(status).toBe(401);
      const got = frames(b);
      const ws = new WebSocket(wsUrl, { headers: { authorization: `Bearer ${acc.server_secret}` } });
      const replies: Json[] = [];
      ws.on('message', (d) => replies.push(JSON.parse(String(d)) as Json));
      await new Promise((r) => ws.once('open', r));
      ws.send(JSON.stringify({ type: 'heartbeat', payload: {} }));
      ws.send(JSON.stringify({ type: 'message', sender_id: 'default_user', timestamp: new Date().toISOString(), payload: { text: 'hello from python' } }));
      ws.send('not json');
      await until(() => got.length === 1 && replies.some((r) => r.payload?.message === 'Invalid JSON.'));
      expect(got[0]?.frame).toMatchObject({ type: 'message', payload: { text: 'hello from python' } });
      expect(replies.find((r) => r.payload?.message === 'Invalid JSON.')).toMatchObject({ type: 'error', sender_id: idOf(b).agentId });
      expect(net(b).peers()[0]).toMatchObject({ peer_id: py.agentId, transport: 'ws', encrypted: false });
      // The token is single use.
      const again = new WebSocket(wsUrl, { headers: { authorization: `Bearer ${acc.server_secret}` } });
      expect(await new Promise<number>((r) => again.on('unexpected-response', (_q, res) => r(res.statusCode ?? 0)).on('error', () => undefined))).toBe(401);
      ws.close();
    } finally {
      await new Promise((r) => fake.close(r));
    }
  });

  it('limits strangers: requests per address per hour and waiting requests (D16)', async () => {
    const b = await node('    allow_plaintext: true\n    requests_per_hour: 3\n    max_pending: 2\n');
    const send = (n: number) => call(b, 'POST', '/api/v1/network/request', { token: null, body: pythonRequest(newIdentity(), 'http://127.0.0.1:9', b.base, `secret-number-${n}-0123456789`) });
    expect((await send(1)).json.status).toBe('pending');
    expect((await send(2)).json.status).toBe('pending');
    const full = await send(3);
    expect(full.status).toBe(429);
    expect(full.json.detail).toContain('waiting for approval');
    const many = await send(4);
    expect(many.status).toBe(429);
    expect(many.json.detail).toContain('from this address');
  });

  it('works through the public listener alone, which serves only the peer-facing routes (D17)', async () => {
    const pubA = freePort();
    const pubB = freePort();
    const a = await boot('', [], { a2a: false, p2p: '', publicPort: pubA });
    const b = await boot('', [], { a2a: false, p2p: '', publicPort: pubB });
    const bPublic = `http://127.0.0.1:${pubB}`;
    const connecting = call(a, 'POST', '/api/v1/network/connect', { body: { url: bPublic } });
    await until(async () => ((await call(b, 'GET', '/api/v1/network/pending')).json.pending as Json[]).length === 1);
    const [p] = (await call(b, 'GET', '/api/v1/network/pending')).json.pending as Json[];
    expect(p?.peer_url).toBe(`http://127.0.0.1:${pubA}`);
    await call(b, 'POST', `/api/v1/network/pending/${p?.request_id}/accept`);
    expect((await connecting).json).toMatchObject({ status: 'connected', encrypted: true });
    await until(() => net(b).peers().length === 1);
    // The operator routes and the operator's live socket are not on the public listener.
    expect((await fetch(`${bPublic}/api/v1/network/pending`, { headers: { authorization: `Bearer ${b.admin}` } })).status).toBe(404);
    const live = new WebSocket(`ws://127.0.0.1:${pubB}/api/v2/ws`);
    expect(await new Promise<number>((r) => live.on('unexpected-response', (_q, res) => r(res.statusCode ?? 0)).on('error', () => undefined))).toBe(404);
  });

  it('a signed contact may come from a new address; a stolen id with another key, or unsigned from elsewhere, is not let in (TST-1053, TST-1054, TST-1074)', async () => {
    const b = await node('    allow_plaintext: true\n    require_signed: false\n');
    const py = newIdentity();
    const store = b.app.kernel.services.get(P2P_STORE);
    await store.remember({ peerId: py.agentId, peerUrl: 'http://127.0.0.1:9', pubkey: py.pubkey, e2e: false });
    // Same key, new address: a known contact, let in without asking.
    const moved = await call(b, 'POST', '/api/v1/network/request', { token: null, body: pythonRequest(py, 'http://127.0.0.1:10', b.base) });
    expect(moved.json.status).toBe('auto_accepting');
    // The contact's id signed with someone else's key.
    const thief = newIdentity();
    const forged = { ...pythonRequest(thief, 'http://127.0.0.1:11', b.base), initiator_id: py.agentId };
    const stolen = await call(b, 'POST', '/api/v1/network/request', { token: null, body: forged });
    expect(stolen.status).toBe(400);
    expect(stolen.json.detail).toContain('does not belong');
    // An unsigned contact: a request with its id from another address waits for the operator.
    const old = newIdentity();
    await store.remember({ peerId: old.agentId, peerUrl: 'http://127.0.0.1:12', pubkey: null, e2e: false });
    const { signature: _s, initiator_pubkey: _k, signed_at: _t, ...unsigned } = pythonRequest(old, 'http://127.0.0.1:13', b.base);
    const impostor = await call(b, 'POST', '/api/v1/network/request', { token: null, body: unsigned });
    expect(impostor.json.status).toBe('pending');
    // From its own address it is let in.
    const { signature: _s2, initiator_pubkey: _k2, signed_at: _t2, ...home } = pythonRequest(old, 'http://127.0.0.1:12', b.base, 'another-client-secret-0123456789');
    expect((await call(b, 'POST', '/api/v1/network/request', { token: null, body: home })).json.status).toBe('auto_accepting');
  });

  it("when both sides dial each other, only the smaller id's attempt goes through (NET-510, TST-1065)", async () => {
    const b = await node('    allow_plaintext: true\n');
    const me = idOf(b).agentId;
    let larger = newIdentity();
    while (larger.agentId <= me) larger = newIdentity();
    let smaller = newIdentity();
    while (smaller.agentId >= me) smaller = newIdentity();
    const dialling = (net(b) as unknown as { connecting: Set<string> }).connecting;
    dialling.add(larger.agentId);
    dialling.add(smaller.agentId);
    // B (smaller) is dialling a larger id: B's own attempt wins, so the larger one's request is refused.
    const lose = await call(b, 'POST', '/api/v1/network/request', { token: null, body: pythonRequest(larger, 'http://127.0.0.1:9', b.base) });
    expect(lose.status).toBe(409);
    const win = await call(b, 'POST', '/api/v1/network/request', { token: null, body: pythonRequest(smaller, 'http://127.0.0.1:9', b.base, 'other-client-secret-0123456789') });
    expect(win.json.status).toBe('pending');
  });

  // TST-1070, TST-1071
  it('refuses to connect to itself, and P2P off answers 503', async () => {
    const a = await node();
    const self = await call(a, 'POST', '/api/v1/network/connect', { body: { url: `${a.base}/` } });
    expect(self.status).toBe(400);
    expect(self.json.detail).toContain('own P2P URL');
    const own = await call(a, 'POST', '/api/v1/network/request', { token: null, body: pythonRequest(idOf(a), 'http://127.0.0.1:9', a.base) });
    expect(own.json.detail).toContain('belongs to this agent itself');
    const notHttps = await call(a, 'POST', '/api/v1/network/connect', { body: { url: 'http://peer.example' } });
    expect(notHttps.json.detail).toContain('must use https');
    const self2 = await call(a, 'GET', '/api/v1/network/self', { token: null });
    expect(self2.json).toEqual({ network_enabled: true, agent_id: idOf(a).agentId, public_url: a.base, transport: 'ws', e2e: true, webrtc: false });

    // Switched off while running: the peer-facing routes answer 503 at once.
    const off = a;
    off.app.kernel.services.get(CONFIG).patch([{ path: 'network.p2p.enabled', value: false }], { kind: 'operator', id: 'test', via: 'api' });
    const r = await call(off, 'POST', '/api/v1/network/request', { token: null, body: pythonRequest(newIdentity(), 'http://127.0.0.1:9', off.base) });
    expect(r.status).toBe(503);
  });
});

/** A connected pair: A dialled B, B's operator accepted. B runs `script` for its turns. */
async function pair(script: ScriptStep[] = [], bP2p = '') {
  const a = await node();
  const b = await boot('', script, { a2a: false, p2p: bP2p });
  const connecting = call(a, 'POST', '/api/v1/network/connect', { body: { url: b.base } });
  await until(async () => ((await call(b, 'GET', '/api/v1/network/pending')).json.pending as Json[]).length === 1);
  const [p] = (await call(b, 'GET', '/api/v1/network/pending')).json.pending as Json[];
  await call(b, 'POST', `/api/v1/network/pending/${p?.request_id}/accept`);
  expect((await connecting).status).toBe(200);
  await until(() => net(b).peers().length === 1);
  return { a, b, A: idOf(a).agentId, B: idOf(b).agentId, llm: b.app.kernel.services.get(LLM) as unknown as FakeLlm };
}
const texts = (got: { frame: PeerFrame }[], type = 'message') => got.filter((g) => g.frame.type === type).map((g) => g.frame.payload.text ?? g.frame.payload.message);

describe('P2P conversations (spec 14 §4.7, ADR 0019 §6–7)', () => {
  it("a peer's message is a labelled turn in its own untrusted conversation; the reply goes back", async () => {
    const { a, b, A, B, llm } = await pair([{ text: 'Hello A, B here.' }]);
    const got = frames(a);
    net(a).send(B, 'message', { text: 'Hi B', context: 'planning the trip' });
    await until(() => texts(got).length === 1);
    expect(texts(got)).toEqual(['Hello A, B here.']);
    expect(got[0]?.frame.sender_id).toBe(B);
    // NET-609: the model sees who is talking.
    const sent = JSON.stringify(llm.requests[0]?.messages);
    expect(sent).toContain(JSON.stringify(labelled(A, 'Hi B', 'planning the trip')).slice(1, -1));
    // NET-608: the model is told how agent conversations end (found missing in the live Python test).
    const system = llm.requests[0]?.messages[0];
    expect(system?.role).toBe('system_prompt');
    expect(system?.parts[0]?.type === 'text' && system.parts[0].text).toContain(P2P_PROMPT);
    // NET-605: the conversation belongs to the peer's own user, surface p2p, and is listed with the peer.
    const peers = (await call(b, 'GET', '/api/v1/network/peers')).json.peers as Json[];
    const sessionId = peers[0]?.session_id as string;
    const session = await b.app.kernel.services.get(CONVERSATIONS).getSession(sessionId);
    expect(session).toMatchObject({ ownerUserId: `p2p-${A}` });
    // TST-1075: the contact row records it.
    expect((await b.app.kernel.services.get(P2P_STORE).contact(A))?.sessionId).toBe(sessionId);
    const msgs = await b.app.kernel.services.get(CONVERSATIONS).loadMessages(sessionId);
    expect(msgs.find((m) => m.role === 'user')?.author).toMatchObject({ kind: 'agent' });
    // NET-610: untrusted, role p2p_peer.
    const principal = b.app.kernel.services.get(P2P_CONVERSATIONS).principal({ peerId: A, pubkey: idOf(a).pubkey });
    expect(principal).toMatchObject({ kind: 'peer_agent', role: 'p2p_peer', trust: 'untrusted', userId: `p2p-${A}` });
    // The same conversation next time (TST-1076).
    net(a).send(B, 'message', { text: 'again' });
    await until(() => llm.requests.length === 2);
    expect((await call(b, 'GET', '/api/v1/network/peers')).json.peers[0].session_id).toBe(sessionId);
    // TST-1077: with nothing in memory (as after a restart), the stored contact brings back the same conversation and its history.
    b.app.kernel.services.get(P2P_CONVERSATIONS).forget(A);
    net(a).send(B, 'message', { text: 'after restart' });
    await until(() => llm.requests.length === 3);
    expect(b.app.kernel.services.get(P2P_CONVERSATIONS).conversationOf(A)).toBe(sessionId);
    expect(JSON.stringify(llm.requests[2]?.messages)).toContain('Hi B');
  });

  it('each peer has its own conversation; a recorded conversation that is gone is replaced (TST-1078, TST-1079)', async () => {
    const { a, b, A, B } = await pair([{ text: 'one' }, { text: 'two' }, { text: 'three' }]);
    const c = await node();
    const connecting = call(c, 'POST', '/api/v1/network/connect', { body: { url: b.base } });
    await until(async () => ((await call(b, 'GET', '/api/v1/network/pending')).json.pending as Json[]).length === 1);
    const [p] = (await call(b, 'GET', '/api/v1/network/pending')).json.pending as Json[];
    await call(b, 'POST', `/api/v1/network/pending/${p?.request_id}/accept`);
    expect((await connecting).status).toBe(200);
    const C = idOf(c).agentId;
    const conv = b.app.kernel.services.get(P2P_CONVERSATIONS);
    const store = b.app.kernel.services.get(P2P_STORE);
    net(a).send(B, 'message', { text: 'from A' });
    await until(() => conv.conversationOf(A) !== null);
    net(c).send(B, 'message', { text: 'from C' });
    await until(() => conv.conversationOf(C) !== null);
    expect(conv.conversationOf(C)).not.toBe(conv.conversationOf(A));
    // A's recorded conversation no longer exists: its next message gets a new one, recorded on the contact.
    const old = conv.conversationOf(A);
    conv.forget(A);
    await store.setSession(A, 'ses_gone');
    net(a).send(B, 'message', { text: 'again' });
    await until(() => conv.conversationOf(A) !== null);
    const fresh = conv.conversationOf(A);
    expect(fresh).not.toBe(old);
    expect(fresh).not.toBe('ses_gone');
    expect((await store.contact(A))?.sessionId).toBe(fresh);
  });

  it('holds replies over the auto-reply limit, whole, until the operator sends them (NET-614, D21)', async () => {
    const long = `Second reply. ${'x'.repeat(800)} END`;
    const { a, b, A, B } = await pair([{ text: 'First reply.' }, { text: long }, { text: 'Third reply.' }], '    auto_reply_limit: 1\n');
    const got = frames(a);
    net(a).send(B, 'message', { text: 'one' });
    await until(() => texts(got).length === 1);
    net(a).send(B, 'message', { text: 'two' });
    let held: Json[] = [];
    await until(async () => (held = (await call(b, 'GET', '/api/v1/network/held')).json.held as Json[]).length === 1);
    expect(held[0]).toMatchObject({ peer_id: A, kind: 'reply', text: long });
    expect(texts(got)).toEqual(['First reply.']);
    const sent = await call(b, 'POST', `/api/v1/network/held/${held[0]?.held_id}/send`, { body: {} });
    expect(sent.json).toMatchObject({ outcome: 'sent', peer_id: A });
    await until(() => texts(got).length === 2);
    expect(texts(got)[1]).toBe(long);
    expect((await call(b, 'GET', '/api/v1/network/held')).json.held).toEqual([]);
    // The count started again: the next reply goes straight through.
    net(a).send(B, 'message', { text: 'three' });
    await until(() => texts(got).length === 3);
    expect(texts(got)[2]).toBe('Third reply.');
    expect((await call(b, 'DELETE', '/api/v1/network/held/nope')).status).toBe(404);
  });

  it('/end closes the conversation; a goodbye to a closed conversation starts no turn (NET-608, NET-613)', async () => {
    const { a, B, llm } = await pair([{ text: 'Nice talking.\n/end' }, { text: 'Welcome back.' }]);
    const got = frames(a);
    net(a).send(B, 'message', { text: 'Thanks, bye' });
    await until(() => texts(got).length === 1);
    expect(texts(got)[0]).toBe('Nice talking.\n/end');
    net(a).send(B, 'message', { text: '/end' });
    await new Promise((r) => setTimeout(r, 200));
    expect(llm.requests.length).toBe(1);
    // A new message opens it again.
    net(a).send(B, 'message', { text: 'One more thing' });
    await until(() => texts(got).length === 2);
    expect(texts(got)[1]).toBe('Welcome back.');
  });

  it('a task request only asks the operator; allowing it tells the agent, which runs with the peer\'s trust (NET-611)', async () => {
    const { a, b, A, B, llm } = await pair([{ text: 'Done: the weather is sunny.' }]);
    const got = frames(a);
    net(a).send(B, 'task_request', { tool_name: 'get_weather', args: { city: 'Colombo' } });
    await until(() => texts(got, 'status').length === 1);
    const status = got.find((g) => g.frame.type === 'status')?.frame.payload as Json;
    expect(status.message).toBe('task_request received, awaiting local approval.');
    const held = (await call(b, 'GET', '/api/v1/network/held')).json.held as Json[];
    expect(held[0]).toMatchObject({ held_id: status.approval_id, peer_id: A, kind: 'task', text: 'get_weather', args: { city: 'Colombo' } });
    expect(llm.requests.length).toBe(0);
    net(a).send(B, 'task_request', { args: {} });
    await until(() => texts(got, 'error').includes('task_request missing a valid tool_name.'));
    expect((await call(b, 'POST', `/api/v1/network/held/${status.approval_id}/send`, { body: {} })).json.outcome).toBe('started');
    await until(() => texts(got).length === 1);
    expect(texts(got)[0]).toBe('Done: the weather is sunny.');
    expect(JSON.stringify(llm.requests[0]?.messages)).toContain("The operator allowed agent");
  });

  it('a failed turn tells the peer only that it failed (D18)', async () => {
    const { a, B } = await pair([{ error: 'auth', message: 'secret internal detail' }]);
    const got = frames(a);
    net(a).send(B, 'message', { text: 'hello?' });
    await until(() => texts(got, 'error').length >= 1, 8000);
    expect(texts(got, 'error')[0]).toBe(FAILED_TEXT);
    expect(JSON.stringify(got)).not.toContain('secret internal detail');
  });

  // TST-1059, TST-1060
  it("a teammate on a signed roster connects without a prompt and talks with its roster role's trust (NET-512, NET-610)", async () => {
    const a = await node();
    const admin = generateKeyPairSync('ed25519').privateKey;
    const root = join(mkdtempSync(join(tmpdir(), 'agento-p2p-team-')), '.agento');
    mkdirSync(root, { recursive: true });
    const roster = signRoster({ team: 'ops', version: 1, issued_at: '2026-12-14T10:00:00+00:00', members: [{ agent_id: idOf(a).agentId, pubkey: idOf(a).pubkey, name: 'Agent A', role: 'teammate' }] }, admin);
    writeFileSync(join(root, 'ops.yaml'), stringify(roster, { version: '1.1' }));
    const teams = `  teams:\n    - name: ops\n      admin_pubkeys: ["${new AgentIdentity(admin).pubkey}"]\n      roster: ops.yaml\n`;
    const b = await boot('', [{ text: 'Hi teammate.' }], { a2a: false, root, p2p: teams, yaml: 'auth:\n  roles:\n    teammate:\n      scopes: [chat]\n      trust: trusted\n' });
    const done = await call(a, 'POST', '/api/v1/network/connect', { body: { url: b.base, wait_seconds: 10 } });
    expect(done.json).toMatchObject({ status: 'connected', peer_id: idOf(b).agentId, encrypted: true });
    expect((await call(b, 'GET', '/api/v1/network/pending')).json.pending).toEqual([]);
    const principal = b.app.kernel.services.get(P2P_CONVERSATIONS).principal({ peerId: idOf(a).agentId, pubkey: idOf(a).pubkey });
    expect(principal).toMatchObject({ kind: 'peer_agent', role: 'teammate', trust: 'trusted', attributes: { name: 'Agent A', team: 'ops', authenticator: 'team_roster' } });
    // Without a proven key the roster does not count.
    expect(b.app.kernel.services.get(P2P_CONVERSATIONS).principal({ peerId: idOf(a).agentId, pubkey: null })).toMatchObject({ role: 'p2p_peer', trust: 'untrusted' });
    const got = frames(a);
    net(a).send(idOf(b).agentId, 'message', { text: 'Hello' });
    await until(() => texts(got).includes('Hi teammate.'));
  });
});

const runTool = async (at: Instance, name: string, args: Record<string, unknown>, sessionId = 'ses_test') => {
  const t = at.app.kernel.services.get(TOOLS).get(name);
  if (!t) throw new Error(`no tool ${name}`);
  const out = (await t.execute(t.input.parse(args), { session: { id: sessionId }, signal: new AbortController().signal } as never)) as ToolOutput;
  return { text: typeof out === 'string' ? out : String(out.content), error: typeof out !== 'string' && out.status === 'error', policy: t.approvalPolicy?.(t.input.parse(args), {} as never) };
};
const cli = async (at: Instance, ...args: string[]) => {
  const out: string[] = [];
  const code = await main(['p2p', ...args, '--home', at.root], { out: (t) => void out.push(t), err: (t) => void out.push(t), env: {}, cwd: at.root });
  return { code, text: out.join('\n') };
};

describe('P2P tools and CLI (NET-801…804, ADR 0019 step 4)', () => {
  it('the tools: own url, connect (own url refused before approval), list, send with a private goal (D22, TST-1073)', async () => {
    const { a, b, A, B } = await pair([{ text: 'Sure, Tuesday works.' }]);
    expect((await runTool(a, 'get_my_p2p_url', {})).text).toBe(`My P2P url is ${a.base} (agent_id=${A}). Share this url with another agent so they can connect_p2p_peer to me.`);
    const self = await runTool(a, 'connect_p2p_peer', { url: `${a.base}/` });
    expect(self).toMatchObject({ error: true, policy: 'skip' });
    expect(self.text).toContain('own P2P URL');
    expect((await runTool(a, 'connect_p2p_peer', { url: 'https://peer.example' })).policy).toBe('ask');
    expect((await runTool(a, 'list_connected_p2p_peers', {})).text).toBe(`Connected peers:\n- ${B} (end-to-end encrypted, over http (local))`);
    expect((await runTool(a, 'send_p2p_message', { peer_id: 'nobody', text: 'x' })).text).toContain("no connected peer 'nobody'");

    const got = frames(a);
    const sent = await runTool(a, 'send_p2p_message', { peer_id: B, text: 'Can we meet Tuesday?', context: 'scheduling', goal: 'Get a meeting this week' });
    expect(sent.text).toBe(`Message sent to peer '${B}'.`);
    // B's answer comes back into A's conversation with B, where A's agent sees it.
    await until(async () => (await b.app.kernel.services.get(P2P_CONVERSATIONS).conversationOf(A)) !== null && texts(got).length === 1);
    const sessionId = a.app.kernel.services.get(P2P_CONVERSATIONS).conversationOf(B) as string;
    const msgs = await a.app.kernel.services.get(CONVERSATIONS).loadMessages(sessionId);
    // D22: the goal and the sent text are system events, never human or AI messages.
    expect(msgs.map((m) => [m.role, m.meta?.eventKind ?? ''])).toEqual(expect.arrayContaining([['system_event', 'p2p_goal'], ['system_event', 'p2p_sent']]));
    expect(msgs.some((m) => m.role === 'assistant' && JSON.stringify(m.parts).includes('Can we meet Tuesday'))).toBe(false);
    expect(JSON.stringify(msgs)).toContain('this is not shared with them');
  });

  it('the CLI drives the running agent: self, connect, pending, accept, peers, held, send, drop, disconnect', async () => {
    const a = await node();
    const b = await boot('', [{ text: 'One.' }, { text: 'Two (held).' }, { text: 'Three (held).' }], { a2a: false, p2p: '    auto_reply_limit: 1\n' });
    expect((await cli(a, 'self')).text).toContain(`P2P address: ${a.base}`);
    const connecting = cli(a, 'connect', b.base);
    let pending = '';
    await until(async () => (pending = (await cli(b, 'pending')).text).includes(idOf(a).agentId));
    expect(pending).toContain('signed, end-to-end encrypted');
    const requestId = pending.split(' ')[0] as string;
    expect((await cli(b, 'accept', requestId)).text).toContain('end-to-end encrypted');
    const done = await connecting;
    expect(done.code).toBe(0);
    expect(done.text).toContain(`Connected to ${idOf(b).agentId}, end-to-end encrypted.`);
    expect(done.text).toMatch(/Safety number: \d{5} /);
    expect((await cli(a, 'peers')).text).toContain(idOf(b).agentId);

    const got = frames(a);
    net(a).send(idOf(b).agentId, 'message', { text: 'm1' });
    await until(() => texts(got).length === 1);
    net(a).send(idOf(b).agentId, 'message', { text: 'm2' });
    net(a).send(idOf(b).agentId, 'message', { text: 'm3' });
    let held = '';
    await until(async () => ((held = (await cli(b, 'held')).text).match(/p2ph_/g) ?? []).length === 2);
    expect(held).toContain('Two (held).');
    const ids = held.match(/p2ph_[0-9a-f]+/g) as string[];
    expect((await cli(b, 'send', ids[0] as string)).text).toContain('Sent to');
    await until(() => texts(got).includes('Two (held).'));
    expect((await cli(b, 'drop', ids[1] as string)).text).toBe(`Dropped ${ids[1]}.`);
    expect((await cli(b, 'held')).text).toBe('Nothing is held.');
    expect((await cli(b, 'drop', 'p2ph_nope')).code).not.toBe(0);
    expect((await cli(a, 'disconnect', idOf(b).agentId)).text).toContain('Disconnected');
    expect((await cli(a, 'forget', idOf(b).agentId)).text).toContain('Forgot');
    expect((await cli(a, 'forget', idOf(b).agentId)).code).not.toBe(0);
    expect((await cli(a, 'nonsense')).code).not.toBe(0);
  });
});

describe('P2P handshake secrets at rest and on the wire (spec 09 D12, spec 14 D24)', () => {
  it('pending rows keep only a hash of the client secret, both sides, and the request says is_self_assigned: true', async () => {
    const { DB } = await import('@oneagento/store');
    const rows = async (at: Instance) => JSON.stringify(await at.app.kernel.services.get(DB).selectFrom('p2p_pending').selectAll().execute());
    const sha = (s: string) => createHash('sha256').update(s).digest('hex');

    // Outbound: a receiver that records the request and leaves it pending.
    let seen: Json | undefined;
    const receiver: Server = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        if (req.url === '/api/v1/network/request') seen = JSON.parse(body) as Json;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ status: 'pending', request_id: 'r1' }));
      });
    });
    await new Promise<void>((r) => receiver.listen(0, '127.0.0.1', r));
    const receiverUrl = `http://127.0.0.1:${(receiver.address() as { port: number }).port}`;
    const a = await node();
    const dialling = net(a).connect(receiverUrl, { timeoutMs: 3000 }).catch(() => undefined);
    await until(() => seen !== undefined);
    expect(seen?.is_self_assigned).toBe(true);
    const clientSecret = String(seen?.client_secret);
    expect(clientSecret.length).toBeGreaterThanOrEqual(32);
    const outbound = await rows(a);
    expect(outbound).toContain(sha(clientSecret));
    expect(outbound).not.toContain(clientSecret);
    await dialling;
    receiver.close();

    // Inbound: a Python-style request waits for the operator; the row has the hash, no server secret.
    const b = await node('    allow_plaintext: true\n');
    const py = newIdentity();
    const secret = 'inbound-client-secret-0123456789abcdef';
    const asked = await call(b, 'POST', '/api/v1/network/request', { token: null, body: pythonRequest(py, `http://127.0.0.1:${freePort()}`, b.base, secret) });
    expect(asked.json.status).toBe('pending');
    const inbound = await rows(b);
    expect(inbound).toContain(sha(secret));
    expect(inbound).not.toContain(secret);
    expect(inbound).toContain('"server_secret":null');
    // The operator can still accept it (the secret is held in memory while it waits); the initiator is unreachable here.
    const accepted = await call(b, 'POST', `/api/v1/network/pending/${asked.json.request_id}/accept`);
    expect(accepted.status).toBe(502);
    expect(JSON.stringify(accepted.json)).toContain('Could not reach initiator');
  });

  it('ISS-025: the same signed request sent twice is refused the second time', async () => {
    const b = await node('    allow_plaintext: true\n');
    const body = pythonRequest(newIdentity(), `http://127.0.0.1:${freePort()}`, b.base, 'replayed-client-secret-0123456789ab');
    expect((await call(b, 'POST', '/api/v1/network/request', { token: null, body })).json.status).toBe('pending');
    const again = await call(b, 'POST', '/api/v1/network/request', { token: null, body });
    expect(again.status).toBe(400);
    expect(JSON.stringify(again.json)).toContain('this signed request was already used');
  });

  it('ISS-025: agento team sign --valid-days writes a signed, quoted expires_at', async () => {
    const { teamSign } = await import('../src/team.ts');
    const { generateKeyPairSync: gen } = await import('node:crypto');
    const dirPath = mkdtempSync(join(tmpdir(), 'agento-team-'));
    const keyPath = join(dirPath, 'admin.pem');
    writeFileSync(keyPath, gen('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }) as string);
    const member = newIdentity();
    writeFileSync(join(dirPath, 'r.yaml'), stringify({ team: 'ops', members: [{ agent_id: member.agentId, pubkey: member.pubkey }] }));
    const out = teamSign(join(dirPath, 'r.yaml'), keyPath, new Date('2026-12-24T00:00:00Z'), 30);
    expect(out).toContain('valid until 2027-01-23T00:00:00+00:00');
    const text = (await import('node:fs')).readFileSync(join(dirPath, 'r.yaml'), 'utf8');
    expect(text).toContain("expires_at: '2027-01-23T00:00:00+00:00'");
    expect(() => teamSign(join(dirPath, 'r.yaml'), keyPath, new Date(), -1)).toThrow('--valid-days must be a positive number of days.');
  });

  it('SEC-V31, spec 09 D18: one key path from the instance paths; team CLI, P2P self, the A2A JWKS and the identity agree on the agent id', async () => {
    const { showIdentity } = await import('../src/team.ts');
    const at = await boot('', [], { p2p: '' });
    const paths = at.app.paths;
    expect(paths.agentKeyFile).toBe(join(at.root, 'state', 'agent_key.pem'));
    expect(paths.a2aTokenKeyFile).toBe(join(at.root, 'state', 'a2a_token_key.pem'));
    const id = idOf(at).agentId;
    expect(AgentIdentity.fromFile(paths.agentKeyFile).agentId).toBe(id);
    expect((await call(at, 'GET', '/api/v1/network/self', { token: null })).json.agent_id).toBe(id);
    expect((await call(at, 'GET', '/oauth/jwks.json', { token: null })).json.keys[0].kid).toBe(id);
    expect(showIdentity(at.root)).toContain(`agent_id: ${id}\n`);
  });
});
