import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { AgentIdentity } from '@oneagento/network';
import { migrate, openDb } from '@oneagento/store';
import { testDsn } from '@oneagento/testkit';
import {
  E2eChannel, E2eError, Ephemeral, PeerUrlError, SELF_CONNECT_CODE_MESSAGE, SELF_CONNECT_ID_MESSAGE, SELF_CONNECT_URL_MESSAGE, checkPeerUrl,
  e2eAcceptMessage, e2eRequestMessage, offerVerifies, parseOffer, sameEndpoint, sessionKeys,
} from '../src/index.ts';

const fresh = () => new AgentIdentity(generateKeyPairSync('ed25519').privateKey);

/** Both sides of a handshake, as the routes will run it (ADR 0019 §3). */
function handshake() {
  const a = fresh();
  const b = fresh();
  const secret = 'client-secret';
  const signedAt = 1_700_000_000;
  const ea = new Ephemeral();
  const reqMsg = (key: string) => e2eRequestMessage({ initiatorId: a.agentId, receiverUrl: 'https://b.example/', clientSecret: secret, key, signedAt });
  const offerA = ea.offer(a, reqMsg);
  const eb = new Ephemeral();
  const accMsg = (key: string) => e2eAcceptMessage({ receiverId: b.agentId, initiatorId: a.agentId, clientSecret: secret, initiatorKey: offerA.key, receiverKey: key, signedAt });
  const offerB = eb.offer(b, accMsg);
  const transcript = { requestMessage: reqMsg(offerA.key), initiatorKey: offerA.key, acceptMessage: accMsg(offerB.key), receiverKey: offerB.key };
  const ka = sessionKeys(ea.agree(offerB.key), transcript);
  const kb = sessionKeys(eb.agree(offerA.key), transcript);
  return { a, b, offerA, offerB, reqMsg, accMsg, ka, kb };
}

describe('P2P end-to-end encryption (ADR 0019 §3)', () => {
  it('both sides sign their keys and derive the same session keys', () => {
    const h = handshake();
    expect(offerVerifies(h.a.pubkey, h.offerA, h.reqMsg(h.offerA.key))).toBe(true);
    expect(offerVerifies(h.b.pubkey, h.offerB, h.accMsg(h.offerB.key))).toBe(true);
    // A key swapped in transit (a proxy in the middle) breaks the signature.
    const mitm = new Ephemeral();
    expect(offerVerifies(h.a.pubkey, { ...h.offerA, key: mitm.key }, h.reqMsg(mitm.key))).toBe(false);
    expect(offerVerifies(h.b.pubkey, h.offerA, h.reqMsg(h.offerA.key))).toBe(false);
    expect(h.ka).toEqual(h.kb);
    expect(h.ka.i2r.equals(h.ka.r2i)).toBe(false);
    expect(h.ka.wsToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('the request message trims the receiver URL and hides the client secret', () => {
    const m = e2eRequestMessage({ initiatorId: 'x', receiverUrl: 'https://b.example///', clientSecret: 'hunter2', key: 'K', signedAt: 5 });
    expect(m).toMatch(/^agento-p2p-e2e\/1\|request\|x\|https:\/\/b\.example\|[0-9a-f]{64}\|K\|5$/);
    expect(m).not.toContain('hunter2');
  });

  it('frames round-trip in both directions; tampering, replay, reordering and the wrong direction are refused', () => {
    const h = handshake();
    const ia = new E2eChannel({ keys: h.ka, initiator: true, ownId: h.a.agentId, peerId: h.b.agentId });
    const rb = new E2eChannel({ keys: h.kb, initiator: false, ownId: h.b.agentId, peerId: h.a.agentId });
    const f0 = ia.seal('{"type":"message","text":"hello"}');
    expect(f0).not.toContain('hello');
    expect(rb.open(f0)).toBe('{"type":"message","text":"hello"}');
    expect(ia.open(rb.seal('héllo back ✓'))).toBe('héllo back ✓');
    expect(() => rb.open(f0)).toThrow(E2eError); // replay
    const f1 = ia.seal('one');
    const f2 = ia.seal('two');
    expect(rb.open(f2)).toBe('two');
    expect(() => rb.open(f1)).toThrow(/out-of-order/);
    const f3 = JSON.parse(ia.seal('three')) as { data: string; seq: number };
    const bytes = Buffer.from(f3.data, 'base64url');
    bytes[0] = (bytes[0] ?? 0) ^ 1;
    expect(() => rb.open(JSON.stringify({ ...f3, type: 'e2e', v: 1, data: bytes.toString('base64url') }))).toThrow(/does not decrypt/);
    // A frame moved to another sequence number fails its nonce and AAD.
    const f4 = JSON.parse(ia.seal('four')) as { seq: number };
    expect(() => rb.open(JSON.stringify({ ...f4, seq: f4.seq + 1 }))).toThrow(/does not decrypt/);
    // The initiator's own frame reflected back to it does not open (separate keys per direction).
    expect(() => ia.open(ia.seal('mirror'))).toThrow(/does not decrypt/);
    for (const bad of ['nope', '{"type":"message"}', '{"type":"e2e","v":2,"seq":99,"data":"AAAA"}', '{"type":"e2e","v":1,"seq":-1,"data":"AAAA"}', '{"type":"e2e","v":1,"seq":99,"data":"AA"}']) {
      expect(() => rb.open(bad)).toThrow(E2eError);
    }
  });

  it('a low-order or malformed peer key is refused, and an ephemeral key works once', () => {
    expect(() => new Ephemeral().agree(Buffer.alloc(32).toString('base64url'))).toThrow(/unusable key/);
    expect(() => new Ephemeral().agree('not-a-key')).toThrow(/unusable key/);
    const e = new Ephemeral();
    e.agree(new Ephemeral().key);
    expect(() => e.agree(new Ephemeral().key)).toThrow(/already used/);
  });

  it('offers are parsed strictly', () => {
    const key = new Ephemeral().key;
    expect(parseOffer({ v: 1, key, sig: 's' })).toEqual({ v: 1, key, sig: 's' });
    for (const bad of [undefined, null, 'x', { v: 2, key, sig: 's' }, { v: 1, key: 'short', sig: 's' }, { v: 1, key }, { v: 1, key: 5, sig: 's' }]) {
      expect(parseOffer(bad)).toBeUndefined();
    }
  });
});

describe('peer addresses (NET-505, NET-506)', () => {
  // TST-1069
  it('an address leads to an agent at the same host, port and path, whatever the case', () => {
    expect(sameEndpoint('http://localhost:8000', 'http://localhost:8001')).toBe(false);
    expect(sameEndpoint('ws://LOCALHOST:80/x', 'http://localhost')).toBe(true);
    expect(sameEndpoint('', 'https://a.example')).toBe(false);
    expect(sameEndpoint('https://a.example', undefined)).toBe(false);
    // Two agents behind one gateway.
    expect(sameEndpoint('https://a.example/shop', 'https://a.example/salon')).toBe(false);
    expect(sameEndpoint('https://a.example/shop2', 'https://a.example/shop')).toBe(false);
    expect(sameEndpoint('https://a.example/shop/ui/', 'https://a.example/shop/')).toBe(true);
    expect(sameEndpoint('https://a.example', 'a.example:443')).toBe(true);
    expect(sameEndpoint('https://a.example', 'http://a.example')).toBe(false);
  });

  it('keeps Python\'s self-connect texts', () => {
    expect(SELF_CONNECT_URL_MESSAGE).toContain('own P2P URL');
    expect(SELF_CONNECT_ID_MESSAGE).toContain('belongs to this agent itself');
    expect(SELF_CONNECT_CODE_MESSAGE).toContain('own connection code');
  });

  it('needs https and public addresses, except allowed hosts, and returns the addresses to pin', async () => {
    const resolve = async (host: string) => ({ 'pub.example': ['93.184.216.34'], 'inner.example': ['10.0.0.5'], 'mixed.example': ['93.184.216.34', '127.0.0.1'] })[host] ?? [];
    expect(await checkPeerUrl('https://pub.example/', [], resolve)).toMatchObject({ addresses: ['93.184.216.34'] });
    expect((await checkPeerUrl('https://pub.example//', [], resolve)).url.toString()).toBe('https://pub.example/');
    await expect(checkPeerUrl('http://pub.example', [], resolve)).rejects.toThrow(/must use https, not 'http'/);
    await expect(checkPeerUrl('ftp://pub.example', [], resolve)).rejects.toThrow(PeerUrlError);
    await expect(checkPeerUrl('https://inner.example', [], resolve)).rejects.toThrow(/non-public address \(10\.0\.0\.5\)/);
    await expect(checkPeerUrl('https://mixed.example', [], resolve)).rejects.toThrow(/127\.0\.0\.1/);
    await expect(checkPeerUrl('https://127.0.0.1:8000', [], resolve)).rejects.toThrow(/non-public/);
    await expect(checkPeerUrl('https://nowhere.example', [], resolve)).rejects.toThrow(/could not resolve/);
    await expect(checkPeerUrl('not a url', [], resolve)).rejects.toThrow(/not a valid URL/);
    // Local testing: hosts the operator allowed may be private, and plain http.
    expect(await checkPeerUrl('http://localhost:14116', ['localhost'], resolve)).toEqual({ url: new URL('http://localhost:14116') });
    expect(await checkPeerUrl('https://inner.example', ['INNER.example'], resolve)).toEqual({ url: new URL('https://inner.example') });
  });

  it('refuses hosts with look-alike punctuation', async () => {
    await expect(checkPeerUrl('https://pub。example', [], async () => ['93.184.216.34'])).rejects.toThrow(/plain ASCII/);
    await expect(checkPeerUrl('https://exämple.com', [], async () => ['93.184.216.34'])).rejects.toThrow(/plain ASCII/);
  });
});

describe('P2P tables (migration 0022)', () => {
  it('contacts and pending requests can be stored', async () => {
    const db = openDb({ dsn: testDsn() });
    try {
      expect((await migrate(db)).error).toBeUndefined();
      await db.insertInto('p2p_contacts').values({ peer_id: 'p', peer_url: 'https://p.example', pubkey: 'k', e2e: 1, session_id: null, created_at: 1, last_connected_at: 1 }).execute();
      await db.insertInto('p2p_pending').values({
        request_id: 'r', role: 'receiver', peer_id: 'p', peer_url: 'https://p.example', client_secret: 'c', server_secret: null, pubkey: 'k', e2e: null,
        status: 'pending', address: '93.184.216.34', created_at: 1, expires_at: 2,
      }).execute();
      expect(await db.selectFrom('p2p_contacts').select(['peer_id', 'e2e']).execute()).toEqual([{ peer_id: 'p', e2e: 1 }]);
      expect(await db.selectFrom('p2p_pending').select('status').where('client_secret', '=', 'c').executeTakeFirst()).toEqual({ status: 'pending' });
    } finally {
      await db.destroy();
    }
  });
});
