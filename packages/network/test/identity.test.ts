import { mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { generateKeyPairSync } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stringify } from 'yaml';
import { describe, expect, it } from 'vitest';
import { silentLogger } from '@oneagento/kernel';
import {
  AgentIdentity, ReplayCache, TeamDirectory, acceptMessage, agentIdOf, checkSigned, createKeyFile, loadOrCreateKey, parseKey, parseRosterYaml, pythonJson, requestMessage, rosterPayload,
  safetyNumber, signRoster, verifyRoster,
} from '../src/index.ts';
import type { Roster } from '../src/index.ts';

const dir = () => mkdtempSync(join(tmpdir(), 'agento-net-'));
const fresh = () => new AgentIdentity(generateKeyPairSync('ed25519').privateKey);
const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const py = JSON.parse(fixture('python-identity.json')) as { pubkey: string; agent_id: string; peer_pubkey: string; roster: Roster; payload: string; safety: string; req: string; req_sig: string; acc: string };

describe('agent identity (spec 14 §4.5)', () => {
  // TST-1049
  it('the agent id comes from the key, stays across restarts, and the key file is private', () => {
    const path = join(dir(), 'state', 'agent_key.pem');
    const first = AgentIdentity.fromFile(path);
    expect(first.agentId).toMatch(/^[a-z2-7]{26}$/);
    expect(first.pubkey).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(AgentIdentity.fromFile(path).agentId).toBe(first.agentId);
    expect(agentIdOf(first.pubkey)).toBe(first.agentId);
  });

  it('a key file that is not Ed25519 is an error, not replaced', () => {
    const path = join(dir(), 'agent_key.pem');
    writeFileSync(path, generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }));
    expect(() => loadOrCreateKey(path)).toThrow(/holds a ec key; an Ed25519 key is needed/);
  });

  // TST-1050
  it('a signed message binds the claimed id and must be fresh', () => {
    const me = fresh();
    const other = fresh();
    const now = 1_765_400_000;
    const message = requestMessage({ initiatorId: me.agentId, initiatorUrl: 'https://a.test/', receiverUrl: 'https://b.test', clientSecret: 's', signedAt: now });
    const sig = me.sign(message);
    expect(checkSigned(me.agentId, me.pubkey, sig, now, message, now + 10)).toBeNull();
    expect(checkSigned(me.agentId, undefined, sig, now, message, now)).toBe('unsigned');
    expect(checkSigned(me.agentId, me.pubkey, sig, undefined, message, now)).toBe('unsigned');
    expect(checkSigned(me.agentId, other.pubkey, sig, now, message, now)).toBe('agent_id does not belong to the presented key');
    expect(checkSigned(me.agentId, me.pubkey, sig, now, message, now + 301)).toBe('signature timestamp too far from now');
    expect(checkSigned(me.agentId, me.pubkey, sig, now, `${message}x`, now)).toBe('bad signature');
    expect(checkSigned(me.agentId, me.pubkey, 'not-a-signature', now, message, now)).toBe('bad signature');
    // Padding is accepted on the way in.
    expect(checkSigned(me.agentId, `${me.pubkey}=`, `${sig}==`, String(now), message, now)).toBeNull();
  });

  // TST-1051, TST-1087
  it('safety numbers match on both sides, differ per pair, and are 5 groups of 5 digits', () => {
    const [a, b, c] = [fresh(), fresh(), fresh()];
    expect(a.safetyNumber(b.pubkey)).toBe(b.safetyNumber(a.pubkey));
    expect(a.safetyNumber(b.pubkey)).toMatch(/^\d{5}( \d{5}){4}$/);
    expect(a.safetyNumber(c.pubkey)).not.toBe(a.safetyNumber(b.pubkey));
    expect(safetyNumber(a.pubkey, b.pubkey)).toBe(safetyNumber(a.pubkey, b.pubkey));
  });

  // TST-1047
  it('publishes its key as an Ed25519 JWK with the agent id as kid', () => {
    const me = fresh();
    expect(me.jwk()).toEqual({ kty: 'OKP', crv: 'Ed25519', alg: 'EdDSA', use: 'sig', kid: me.agentId, x: me.pubkey });
  });
});

describe('Python AgentO interop (fixtures made by core/auth/agent_identity.py)', () => {
  it('reads the Python key, and signs, builds messages and safety numbers exactly as Python does', () => {
    const pyKey = new AgentIdentity(parseKey(fixture('python-test-key.pem')));
    expect([pyKey.pubkey, pyKey.agentId]).toEqual([py.pubkey, py.agent_id]);
    expect(agentIdOf(py.pubkey)).toBe(py.agent_id);
    expect(requestMessage({ initiatorId: py.agent_id, initiatorUrl: 'https://a.example/', receiverUrl: 'https://b.example//', clientSecret: 'secret', signedAt: 1765400000 })).toBe(py.req);
    expect(acceptMessage({ receiverId: py.agent_id, clientSecret: 'secret', webrtcAnswer: 'ans', signedAt: 1765400001 })).toBe(py.acc);
    expect(pyKey.sign(py.req)).toBe(py.req_sig);
    expect(checkSigned(py.agent_id, py.pubkey, py.req_sig, 1765400000, py.req, 1765400100)).toBeNull();
    expect(safetyNumber(py.peer_pubkey, py.pubkey)).toBe(py.safety);
  });

  it('canonicalises a roster byte for byte as Python json.dumps (sorted keys, \\u escapes, float form)', () => {
    expect(rosterPayload(py.roster)).toBe(py.payload);
    expect([...verifyRoster(py.roster, 'Équipe ☕', [py.pubkey]).keys()]).toEqual([py.roster.members?.[0]?.agent_id]);
    expect(pythonJson({ b: 1, a: ['é', '😀', '\u007f', '\n'], A: 0.1 })).toBe('{"A":0.1,"a":["\\u00e9","\\ud83d\\ude00","\u007f","\\n"],"b":1}');
    expect(pythonJson([1e-5, 1.5e16, 123.456, -0.0001, 1e-4, 0.5])).toBe('[1e-05,1.5e+16,123.456,-0.0001,0.0001,0.5]');
  });
});

describe('team rosters', () => {
  const admin = generateKeyPairSync('ed25519').privateKey;
  const adminPub = new AgentIdentity(admin).pubkey;
  const member = fresh();
  const base = (): Roster => ({ team: 'ops', version: 1, issued_at: '2026-12-11T10:00:00+00:00', members: [{ agent_id: member.agentId, pubkey: member.pubkey, name: 'Bee', role: 'teammate' }] });

  // TST-1056
  it('must be signed by a configured admin, be for this team, and be untampered', () => {
    const signed = signRoster(base(), admin);
    expect([...verifyRoster(signed, 'ops', [adminPub]).keys()]).toEqual([member.agentId]);
    expect(() => verifyRoster(signed, 'dev', [adminPub])).toThrow("roster is for team 'ops', not 'dev'");
    expect(() => verifyRoster(signed, 'ops', [fresh().pubkey])).toThrow("roster is not signed by any of this team's admin keys");
    const tampered = { ...signed, members: [...(signed.members ?? []), { agent_id: fresh().agentId, pubkey: fresh().pubkey }] };
    expect(() => verifyRoster(tampered, 'ops', [adminPub])).toThrow(/not signed/);
    // Signing again replaces this admin's signature and keeps others'.
    const other = generateKeyPairSync('ed25519').privateKey;
    const both = signRoster(signRoster(signed, other), admin);
    expect(both.signatures?.map((s) => s.by)).toEqual([new AgentIdentity(other).pubkey, adminPub]);
  });

  // TST-1057
  it('drops members whose key does not give their agent id', () => {
    const impostor = fresh();
    const r = signRoster({ ...base(), members: [...(base().members ?? []), { agent_id: member.agentId.replace(/^./, 'z'), pubkey: impostor.pubkey }] }, admin);
    const dropped: unknown[] = [];
    expect([...verifyRoster(r, 'ops', [adminPub], (m) => dropped.push(m)).keys()]).toEqual([member.agentId]);
    expect(dropped).toHaveLength(1);
  });

  // TST-1058
  it('membership: first configured team that lists the agent; a bad roster gives no members; a changed file is read again', () => {
    const root = dir();
    writeFileSync(join(root, 'ops.yaml'), stringify(signRoster(base(), admin), { version: '1.1' }));
    writeFileSync(join(root, 'bad.yaml'), stringify({ ...signRoster(base(), admin), team: 'bad' }, { version: '1.1' }));
    const teams = [
      { name: 'bad', admin_pubkeys: [adminPub], roster: 'bad.yaml' },
      { name: 'missing', admin_pubkeys: [adminPub], roster: 'nope.yaml' },
      { name: 'ops', admin_pubkeys: [adminPub], roster: join(root, 'ops.yaml') },
    ];
    const warnings: string[] = [];
    const logger = { ...silentLogger, warn: (m: string) => void warnings.push(m), child: () => logger };
    const directory = new TeamDirectory({ teams: () => teams, baseDir: root, logger });
    expect(directory.membership(member.agentId)).toEqual({ team: 'ops', agent_id: member.agentId, name: 'Bee', role: 'teammate', pubkey: member.pubkey });
    expect(directory.membership(fresh().agentId)).toBeUndefined();
    expect(warnings.some((w) => w.includes("team 'bad': roster not used: roster is not signed"))).toBe(true);
    expect(warnings.some((w) => w.startsWith("team 'missing': no roster at"))).toBe(true);
    expect(directory.status()).toEqual([
      { team: 'bad', members: 0, problem: "roster not used: roster is not signed by any of this team's admin keys" },
      { team: 'missing', members: 0, problem: expect.stringMatching(/^no roster at .*nope\.yaml$/) },
      { team: 'ops', members: 1 },
    ]);
    // Read once while unchanged.
    const count = warnings.length;
    directory.membership(fresh().agentId);
    expect(warnings).toHaveLength(count);
    // A new roster without the member: gone once the file changes.
    writeFileSync(join(root, 'ops.yaml'), stringify(signRoster({ ...base(), members: [] }, admin), { version: '1.1' }));
    utimesSync(join(root, 'ops.yaml'), new Date(), new Date(Date.now() + 5000));
    expect(directory.membership(member.agentId)).toBeUndefined();
  });

  it('createKeyFile refuses to overwrite a key', () => {
    const path = join(dir(), 'admin.pem');
    createKeyFile(path);
    expect(() => createKeyFile(path)).toThrow(/EEXIST/);
  });
});

describe('roster freshness (ISS-025) and timestamps as strings (spec 14 D23)', () => {
  const admin = generateKeyPairSync('ed25519').privateKey;
  const adminPub = new AgentIdentity(admin).pubkey;
  const member = fresh();
  const roster = (over: Partial<Roster> = {}): Roster => ({ team: 'ops', version: 1, issued_at: '2026-12-11T10:00:00Z', members: [{ agent_id: member.agentId, pubkey: member.pubkey }], ...over });
  const setup = (now = () => Date.parse('2026-12-20T00:00:00Z'), stateFile?: string) => {
    const root = dir();
    const warnings: string[] = [];
    const logger = { ...silentLogger, warn: (m: string) => void warnings.push(m), child: () => logger };
    const teams = [{ name: 'ops', admin_pubkeys: [adminPub], roster: 'ops.yaml' }];
    const make = () => new TeamDirectory({ teams: () => teams, baseDir: root, logger, now, ...(stateFile ? { stateFile } : {}) });
    let mtime = Date.now();
    const write = (text: string) => {
      writeFileSync(join(root, 'ops.yaml'), text);
      mtime += 5000;
      utimesSync(join(root, 'ops.yaml'), new Date(mtime), new Date(mtime));
    };
    return { root, warnings, make, write };
  };

  it('D23: an unquoted issued_at stays the string that was signed, so the roster verifies', () => {
    const signed = signRoster(roster(), admin);
    const text = stringify(signed, { version: '1.1' }).replace(/issued_at: ['"]?2026-12-11T10:00:00Z['"]?/, 'issued_at: 2026-12-11T10:00:00Z');
    expect(text).toContain('issued_at: 2026-12-11T10:00:00Z\n');
    expect(parseRosterYaml(text).issued_at).toBe('2026-12-11T10:00:00Z');
    expect(parseRosterYaml('flag: no\n').flag).toBe(false); // still YAML 1.1, as Python reads it
    const { make, write } = setup();
    write(text);
    expect(make().membership(member.agentId)?.team).toBe('ops');
  });

  it('a roster past its expires_at is not used, even while its file stays the same', () => {
    let now = Date.parse('2026-12-20T00:00:00Z');
    const { make, write, warnings } = setup(() => now);
    write(stringify(signRoster(roster({ expires_at: '2026-12-01T00:00:00Z' }), admin), { version: '1.1' }));
    const directory = make();
    expect(directory.membership(member.agentId)).toBeUndefined();
    expect(directory.status()[0]?.problem).toBe('roster not used: it expired at 2026-12-01T00:00:00.000Z');
    write(stringify(signRoster(roster({ version: 2, expires_at: '2026-12-31T00:00:00Z' }), admin), { version: '1.1' }));
    expect(directory.membership(member.agentId)?.team).toBe('ops');
    now = Date.parse('2027-01-01T00:00:00Z');
    expect(directory.membership(member.agentId)).toBeUndefined();
    expect(warnings.some((w) => w.includes('expired at 2026-12-31'))).toBe(true);
    // expires_at is signed: changing it breaks the signature.
    const extended = { ...signRoster(roster({ version: 3, expires_at: '2026-12-31T00:00:00Z' }), admin), expires_at: '2099-01-01T00:00:00Z' };
    expect(() => verifyRoster(extended, 'ops', [adminPub])).toThrow(/not signed/);
    // Without expires_at the payload is Python's, byte for byte.
    expect(rosterPayload(roster())).not.toContain('expires_at');
  });

  it('the version only goes up, a different roster under a seen version is refused, and this survives a restart', () => {
    const stateFile = join(dir(), 'state', 'team_rosters.json');
    const { make, write } = setup(undefined, stateFile);
    const v2 = stringify(signRoster(roster({ version: 2 }), admin), { version: '1.1' });
    write(v2);
    expect(make().membership(member.agentId)?.team).toBe('ops');
    // A restart, then the older roster that still listed someone since removed.
    const directory = make();
    write(stringify(signRoster(roster({ version: 1 }), admin), { version: '1.1' }));
    expect(directory.membership(member.agentId)).toBeUndefined();
    expect(directory.status()[0]?.problem).toBe('roster not used: version 1 is older than version 2, which this agent has already seen');
    write(stringify(signRoster(roster({ version: 2, members: [] }), admin), { version: '1.1' }));
    directory.membership(member.agentId);
    expect(directory.status()[0]?.problem).toBe('roster not used: a different roster with version 2 was seen before; sign changes with a higher version');
    // The same roster again is fine, and a higher version moves the mark.
    write(v2);
    expect(directory.membership(member.agentId)?.team).toBe('ops');
    write(stringify(signRoster(roster({ version: 3 }), admin), { version: '1.1' }));
    expect(directory.membership(member.agentId)?.team).toBe('ops');
    expect(JSON.parse(readFileSync(stateFile, 'utf8')).ops.version).toBe(3);
    expect(statSync(stateFile).mode & 0o777).toBe(0o600);
  });

  it('the replay cache refuses a signature seen inside the freshness window, and forgets it after', () => {
    const cache = new ReplayCache(3);
    expect(cache.replayed('sig-a', 1000, 1000)).toBe(false);
    expect(cache.replayed('sig-a', 1000, 1100)).toBe(true);
    expect(cache.replayed('sig-a', 1000, 1301)).toBe(false); // past signed_at + 300 s it would fail the freshness check anyway
    for (const s of ['b', 'c', 'd']) cache.replayed(s, 2000, 2000);
    expect(cache.replayed('b', 2000, 2000)).toBe(true);
  });
});
