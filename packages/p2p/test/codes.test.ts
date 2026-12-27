import { generateKeyPairSync } from 'node:crypto';
import { deflateSync, inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { AgentIdentity } from '@oneagento/network';
import { CODE_PREFIX, CodeError, codeSigner, decodeCode, dtlsSafetyNumber, encodeCode, makeCode } from '../src/codes.ts';

// Made by Python AgentO's channels/p2p_webrtc.py (_encode_blob / _safety_number), run read-only on 2026-12-18.
const SDP_A = 'v=0\r\no=- 1 1 IN IP4 0.0.0.0\r\na=fingerprint:sha-256 AB:CD:EF:01\r\na=candidate:1 1 UDP 1 10.0.0.1 5000 typ host\r\n';
const SDP_B = 'v=0\r\na=fingerprint:sha-256 12:34:56:78\r\na=fingerprint:sha-1 99:99\r\n';
const PY_CODE = 'AGENTO1:eNpFjjELwjAQhf9KyGwlqdbhoINahS7Sxa0gsUnbgFxKGopV_O9e7CBvOO67x3v35hMHueLePQwH7trWeL7iqjMYblYTUvdGphti6LCJHhQ0k-f8IjbqgciUi9rX6PKESVJ5YWW1ZWL9U7yovLXYGT94iwHGXiVptmP7AxwLOJ1ByMXUKNRWq2AgxlyLKsYtMZJlQggW5oH1bgzRT_W0_r_-fAEkkTxc';
const PY_BLOB = { v: 1, role: 'offer' as const, agent_id: 'abc123', nonce: 'n0nce-xyz', sdp: SDP_A, type: 'offer' };
const PY_SAFETY = 'd4cf-bfa6-8074-1383-b59a-e595';

const now = () => Math.floor(Date.now() / 1000);

describe('WebRTC connection codes (NET-701/702/710, ADR 0027)', () => {
  it('writes the same JSON as Python, padded base64url like Python, and reads Python codes (TST-1082)', () => {
    // The zlib bytes differ (Node bundles another zlib build); both sides inflate either. A Node code,
    // signed fields and all, was decoded by Python's _decode_blob on 2026-12-18.
    const inner = (code: string) => inflateSync(Buffer.from(code.slice(CODE_PREFIX.length), 'base64url')).toString('utf8');
    expect(inner(encodeCode(PY_BLOB))).toBe(inner(PY_CODE));
    expect(encodeCode({ ...PY_BLOB, nonce: 'x' }).length % 4).toBe(0);
    expect(decodeCode(`  ${PY_CODE}\n`)).toEqual(PY_BLOB);
  });

  it('refuses what Python refuses, with its texts: prefix, corruption, version, missing field, truncation (TST-1083, TST-1084, TST-1085, TST-1086)', () => {
    expect(() => decodeCode('nope')).toThrow("Not a valid OneAgento connection code — expected it to start with 'AGENTO1:'.");
    expect(() => decodeCode(`${CODE_PREFIX}@@@`)).toThrow(/^Could not decode connection code: /);
    expect(() => decodeCode(encodeCode({ ...PY_BLOB, v: 2 }))).toThrow('Connection code is malformed or from an incompatible version.');
    expect(() => decodeCode(encodeCode({ ...PY_BLOB, agent_id: '' }))).toThrow("Connection code is missing required field 'agent_id'.");
    expect(() => decodeCode(encodeCode({ ...PY_BLOB, type: '' }))).toThrow("Connection code is missing required field 'type'."); // TST-1084
    // Truncated stream.
    expect(() => decodeCode(PY_CODE.slice(0, 60))).toThrow(/^Could not decode connection code: /);
  });

  it('stops inflating at 64 KiB (a small code cannot expand to gigabytes) (TST-1068)', () => {
    const bomb = CODE_PREFIX + deflateSync(Buffer.alloc(10 * 1024 * 1024, 0x20), { level: 9 }).toString('base64url');
    expect(bomb.length).toBeLessThan(20_000);
    expect(() => decodeCode(bomb)).toThrow('Could not decode connection code: decoded payload exceeds the size limit');
  });

  it('the safety number is the same as Python\'s, the same on both sides, and uses only sha-256 fingerprints', () => {
    expect(dtlsSafetyNumber(SDP_A, SDP_B)).toBe(PY_SAFETY);
    expect(dtlsSafetyNumber(SDP_B, SDP_A)).toBe(PY_SAFETY);
    expect(dtlsSafetyNumber(SDP_A, SDP_B.replace('12:34', '12:35'))).not.toBe(PY_SAFETY);
  });

  it('Node signs its codes; the signature proves the agent and covers the SDP (and so its DTLS fingerprint)', () => {
    const me = new AgentIdentity(generateKeyPairSync('ed25519').privateKey);
    const code = makeCode(me, { role: 'offer', nonce: 'secret-nonce', sdp: SDP_A, type: 'offer' }, now());
    const c = decodeCode(code);
    expect(c).toMatchObject({ role: 'offer', agent_id: me.agentId, pubkey: me.pubkey });
    expect(codeSigner(c, now(), 600)).toEqual({ pubkey: me.pubkey, problem: null });
    // Python ignores the extra fields; a code with them still decodes there (checked against _decode_blob).
    expect(codeSigner({ ...c, sdp: SDP_A.replace('AB:CD', 'AB:CE') }, now(), 600).problem).toBe('bad signature');
    expect(codeSigner({ ...c, nonce: 'other' }, now(), 600).problem).toBe('bad signature');
    const other = new AgentIdentity(generateKeyPairSync('ed25519').privateKey);
    expect(codeSigner({ ...c, pubkey: other.pubkey }, now(), 600).problem).toBe('agent_id does not belong to the presented key');
    expect(codeSigner(c, now() + 600 + 301, 600).problem).toBe('the code has expired');
    expect(codeSigner(c, now() + 600, 600).problem).toBeNull();
    const { pubkey: _p, sig: _s, signed_at: _t, ...bare } = c;
    expect(codeSigner(bare, now(), 600)).toEqual({ pubkey: null, problem: 'unsigned' });
  });

  it('a code error is a CodeError', () => {
    expect(() => decodeCode('x')).toThrow(CodeError);
  });
});
