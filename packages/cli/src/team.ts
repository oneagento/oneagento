import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { Scalar, stringify } from 'yaml';
import { AgentIdentity, agentKeyPath, createKeyFile, parseKey, parseRosterDocument, signRoster } from '@oneagento/network';
import type { Roster } from '@oneagento/network';

/**
 * Team commands (spec 14 NET-412..414): what Python ran as `--identity`, `--team-keygen` and
 * `--team-sign`. Each returns the text to print, or throws with the reason.
 */

/** NET-412: this agent's id and public key, and the roster entry to send a team admin. Makes the key if there is none. */
export function showIdentity(instanceRoot: string): string {
  const me = AgentIdentity.fromFile(agentKeyPath(instanceRoot));
  const entry = stringify([{ agent_id: me.agentId, pubkey: me.pubkey, name: '<your name>', role: 'teammate' }]);
  return `agent_id: ${me.agentId}\npubkey:   ${me.pubkey}\n\nRoster entry to send your team admin (public, not secret):\n${entry}`;
}

/** NET-413: a new team admin key; never overwrites one. */
export function teamKeygen(path: string): string {
  if (existsSync(path)) throw new Error(`${path} already exists — refusing to overwrite a team admin key.`);
  const admin = new AgentIdentity(createKeyFile(path));
  return `Team admin key written to ${path} (keep it private).\nAdmin public key — every member lists it under admin_pubkeys:\n  ${admin.pubkey}`;
}

/** UTC, to the second, with `+00:00` (Python's `isoformat()`). */
export const issuedAt = (now: Date): string => `${now.toISOString().slice(0, 19)}+00:00`;

/**
 * NET-414: sets version (default 1) and issued_at, signs, and rewrites the file keeping its key order.
 * `validDays` adds a signed `expires_at` (Node only: Python cannot verify such a roster).
 */
export function teamSign(rosterPath: string, keyPath: string, now = new Date(), validDays?: number): string {
  // YAML 1.1, as Python reads it: `no`, `on`… mean the same on both sides; timestamps stay strings (spec 14 D23).
  const doc = parseRosterDocument(readFileSync(rosterPath, 'utf8'));
  const roster = (doc.toJS() ?? {}) as Roster;
  if (!roster.team || !Array.isArray(roster.members)) throw new Error('A roster needs `team:` and a `members:` list.');
  const admin = parseKey(readFileSync(keyPath, 'utf8'), keyPath);
  if (!doc.has('version')) doc.set('version', 1);
  // Quoted: an unquoted timestamp is a date to YAML 1.1 readers (Python's), not the string that was signed.
  const at = new Scalar(issuedAt(now));
  at.type = Scalar.QUOTE_SINGLE;
  doc.set('issued_at', at);
  if (validDays !== undefined) {
    if (!Number.isFinite(validDays) || validDays <= 0) throw new Error('--valid-days must be a positive number of days.');
    const until = new Scalar(issuedAt(new Date(now.getTime() + validDays * 86_400_000)));
    until.type = Scalar.QUOTE_SINGLE;
    doc.set('expires_at', until);
  }
  const signed = signRoster(doc.toJS() as Roster, admin);
  doc.set('signatures', signed.signatures);
  writeFileSync(rosterPath, doc.toString());
  const expiry = typeof signed.expires_at === 'string' ? `, valid until ${signed.expires_at}` : '';
  return `Signed ${rosterPath} for team '${roster.team}' (${roster.members.length} members, version ${String(signed.version)}${expiry}).`;
}
