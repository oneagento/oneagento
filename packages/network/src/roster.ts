import type { KeyObject } from 'node:crypto';
import { createHash, sign } from 'node:crypto';
import { parse, parseDocument } from 'yaml';
import type { Document, ParseOptions, DocumentOptions, SchemaOptions } from 'yaml';
import { pythonJson } from './canonical.ts';
import { agentIdOf, b64url, pubkeyOf, verifySignature } from './identity.ts';

/**
 * A team roster (spec 14 §4.5): the agents an admin vouches for. Members of a configured team
 * connect without a prompt; the admin signs the list, so nobody can add themselves.
 */
export interface RosterMember {
  agent_id: string;
  pubkey: string;
  name?: string;
  role?: string;
  [key: string]: unknown;
}

export interface RosterSignature {
  by: string;
  sig: string;
}

export interface Roster {
  team?: string;
  version?: number;
  issued_at?: string;
  /** Node only: after this the roster is not used. Signed when present, so a Python admin cannot verify such a roster. */
  expires_at?: string;
  members?: RosterMember[];
  signatures?: RosterSignature[];
  [key: string]: unknown;
}

/** NET-408: what is signed — team, version, issue time and members (a missing one is null), and `expires_at` when set. */
export function rosterPayload(r: Roster): string {
  return pythonJson({ team: r.team ?? null, version: r.version ?? null, issued_at: r.issued_at ?? null, members: r.members ?? null, ...(r.expires_at !== undefined ? { expires_at: r.expires_at } : {}) });
}

/** sha256 of what was signed: two rosters with one version must be the same roster. */
export const rosterHash = (r: Roster): string => createHash('sha256').update(rosterPayload(r)).digest('hex');

/**
 * YAML 1.1, as Python reads rosters (`no` is false on both sides), but timestamps stay the
 * strings they were written as: an unquoted `issued_at` is the text an admin signed, not a
 * date written back in another form (spec 14 D23).
 */
const ROSTER_YAML: ParseOptions & DocumentOptions & SchemaOptions = { version: '1.1', customTags: (tags) => tags.filter((t) => typeof t === 'string' || t.tag !== 'tag:yaml.org,2002:timestamp') };
export const parseRosterYaml = (text: string): Roster => (parse(text, ROSTER_YAML) ?? {}) as Roster;
export const parseRosterDocument = (text: string): Document => parseDocument(text, ROSTER_YAML);

/** When the roster stops being valid (ms), if it says; an unreadable `expires_at` is an error. */
export function rosterExpiry(r: Roster): number | undefined {
  if (r.expires_at === undefined || r.expires_at === null) return undefined;
  const at = typeof r.expires_at === 'string' ? Date.parse(r.expires_at) : Number.NaN;
  if (!Number.isFinite(at)) throw new RosterError(`expires_at '${String(r.expires_at)}' is not a date and time`);
  return at;
}

/** NET-409: adds (or replaces) this admin's signature; other admins' signatures stay. */
export function signRoster<R extends Roster>(roster: R, adminKey: KeyObject): R {
  const by = pubkeyOf(adminKey);
  const sig = b64url(sign(null, Buffer.from(rosterPayload(roster), 'utf8'), adminKey));
  const others = (roster.signatures ?? []).filter((s) => s.by !== by);
  return { ...roster, signatures: [...others, { by, sig }] };
}

export class RosterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RosterError';
  }
}

function keyMatches(m: RosterMember | undefined): m is RosterMember {
  try {
    return typeof m?.pubkey === 'string' && typeof m.agent_id === 'string' && agentIdOf(m.pubkey) === m.agent_id;
  } catch {
    return false;
  }
}

/**
 * NET-410: the members of `team`, by agent id, when an admin of that team signed this roster.
 * A member whose key does not give their agent id is left out (`onDropped` says who).
 */
export function verifyRoster(roster: Roster, team: string, adminKeys: readonly string[], onDropped?: (member: unknown) => void): Map<string, RosterMember> {
  if (roster.team !== team) throw new RosterError(`roster is for team '${String(roster.team)}', not '${team}'`);
  const payload = rosterPayload(roster);
  const admins = new Set(adminKeys.map((k) => k.trim().replace(/=+$/, '')));
  const signed = (roster.signatures ?? []).some((s) => typeof s?.by === 'string' && admins.has(s.by.replace(/=+$/, '')) && typeof s.sig === 'string' && verifySignature(s.by, payload, s.sig));
  if (!signed) throw new RosterError("roster is not signed by any of this team's admin keys");
  const members = new Map<string, RosterMember>();
  for (const m of roster.members ?? []) {
    if (keyMatches(m)) members.set(m.agent_id, m);
    else onDropped?.(m);
  }
  return members;
}
