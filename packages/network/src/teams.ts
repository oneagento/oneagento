import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import type { Logger } from '@oneagento/kernel';
import { RosterError, parseRosterYaml, rosterExpiry, rosterHash, verifyRoster } from './roster.ts';
import type { RosterMember } from './roster.ts';

export interface TeamConfig {
  name: string;
  admin_pubkeys: string[];
  /** The signed roster file; relative to the instance folder. */
  roster: string;
}

export interface Membership {
  team: string;
  agent_id: string;
  name: string;
  role: string;
  pubkey: string;
}

interface Cached {
  key: string;
  mtimeMs: number;
  members: Map<string, RosterMember>;
  /** Why the roster gives no members, if it cannot be used. */
  problem?: string;
  /** When the roster stops being valid (ms), if it says. */
  expiresAt?: number;
}

/** The highest roster version seen per team, and its hash. */
type Seen = Record<string, { version: number; hash: string }>;

/**
 * NET-411: which configured team an agent belongs to. Teams are tried in config order; a roster
 * is read again only when its file changes. A missing or badly signed roster is a warning and
 * gives that team no members — it never stops the instance.
 */
export class TeamDirectory {
  private readonly cache = new Map<string, Cached>();
  private readonly teams: () => TeamConfig[];
  private readonly baseDir: string;
  private readonly logger: Logger;

  private readonly now: () => number;
  /** Where the version high-water marks are kept, so a restart cannot be fed an older roster. */
  private readonly stateFile?: string;
  private seenCache?: Seen;

  constructor(deps: { teams: () => TeamConfig[]; baseDir: string; logger: Logger; now?: () => number; stateFile?: string }) {
    this.teams = deps.teams;
    this.baseDir = deps.baseDir;
    this.logger = deps.logger;
    this.now = deps.now ?? Date.now;
    if (deps.stateFile) this.stateFile = deps.stateFile;
  }

  private seen(): Seen {
    if (!this.seenCache) {
      try {
        this.seenCache = this.stateFile ? (JSON.parse(readFileSync(this.stateFile, 'utf8')) as Seen) : {};
      } catch {
        this.seenCache = {};
      }
    }
    return this.seenCache;
  }

  private remember(team: string, version: number, hash: string): void {
    const seen = this.seen();
    seen[team] = { version, hash };
    if (!this.stateFile) return;
    try {
      mkdirSync(dirname(this.stateFile), { recursive: true });
      writeFileSync(`${this.stateFile}.tmp`, JSON.stringify(seen, null, 2), { mode: 0o600 });
      renameSync(`${this.stateFile}.tmp`, this.stateFile);
    } catch (err) {
      this.logger.warn('could not save the team roster versions', { error: (err as Error).message });
    }
  }

  /**
   * A roster's version only goes up. An older one (a removed member replaying the roster
   * that still listed them) or a different roster under a version already seen is refused.
   */
  private checkVersion(team: string, version: unknown, hash: string): void {
    const v = typeof version === 'number' && Number.isFinite(version) ? version : 0;
    const before = this.seen()[team];
    if (before && v < before.version) throw new RosterError(`version ${v} is older than version ${before.version}, which this agent has already seen`);
    if (before && v === before.version && hash !== before.hash) throw new RosterError(`a different roster with version ${v} was seen before; sign changes with a higher version`);
    if (!before || v > before.version) this.remember(team, v, hash);
  }

  membership(agentId: string): Membership | undefined {
    for (const team of this.teams()) {
      const m = this.members(team).get(agentId);
      if (m) return { team: team.name, agent_id: m.agent_id, name: typeof m.name === 'string' ? m.name : '', role: typeof m.role === 'string' ? m.role : '', pubkey: m.pubkey };
    }
    return undefined;
  }

  /** Each configured team: how many verified members it has, or why its roster cannot be used. */
  status(): { team: string; members: number; problem?: string }[] {
    return this.teams().map((t) => {
      const members = this.members(t);
      const problem = this.cache.get(this.keyOf(t))?.problem;
      return { team: t.name, members: members.size, ...(problem ? { problem } : {}) };
    });
  }

  private pathOf(team: TeamConfig): string {
    return isAbsolute(team.roster) ? team.roster : join(this.baseDir, team.roster);
  }

  private keyOf(team: TeamConfig): string {
    return JSON.stringify([team.name, this.pathOf(team), team.admin_pubkeys]);
  }

  /** The verified members of one team (empty when its roster cannot be used). */
  members(team: TeamConfig): Map<string, RosterMember> {
    const path = this.pathOf(team);
    const key = this.keyOf(team);
    let mtimeMs: number;
    try {
      mtimeMs = statSync(path).mtimeMs;
    } catch {
      this.warnOnce(key, -1, `team '${team.name}': no roster at ${path}`);
      return new Map();
    }
    const hit = this.cache.get(key);
    if (hit && hit.mtimeMs === mtimeMs) {
      // An expired roster stops counting even while its file stays the same.
      if (hit.expiresAt !== undefined && hit.expiresAt <= this.now()) {
        if (hit.members.size) {
          const problem = `roster not used: it expired at ${new Date(hit.expiresAt).toISOString()}`;
          this.logger.warn(`team '${team.name}': ${problem}`, { path });
          this.cache.set(key, { ...hit, members: new Map(), problem });
        }
        return new Map();
      }
      return hit.members;
    }
    let members = new Map<string, RosterMember>();
    let problem: string | undefined;
    let expiresAt: number | undefined;
    try {
      // YAML 1.1, as Python reads it, so both sides sign and check the same values; timestamps stay strings (spec 14 D23).
      const roster = parseRosterYaml(readFileSync(path, 'utf8'));
      const verified = verifyRoster(roster, team.name, team.admin_pubkeys, (m) =>
        this.logger.warn(`team '${team.name}': a roster member's key does not match its agent_id; left out`, { member: (m as { agent_id?: unknown })?.agent_id }));
      expiresAt = rosterExpiry(roster);
      if (expiresAt !== undefined && expiresAt <= this.now()) throw new RosterError(`it expired at ${new Date(expiresAt).toISOString()}`);
      this.checkVersion(team.name, roster.version, rosterHash(roster));
      members = verified;
    } catch (err) {
      problem = `roster not used: ${(err as Error).message}`;
      this.logger.warn(`team '${team.name}': ${problem}`, { path });
    }
    this.cache.set(key, { key, mtimeMs, members, ...(problem ? { problem } : {}), ...(expiresAt !== undefined ? { expiresAt } : {}) });
    return members;
  }

  private warnOnce(key: string, mtimeMs: number, message: string): void {
    const hit = this.cache.get(key);
    if (hit?.mtimeMs === mtimeMs) return;
    this.logger.warn(message);
    this.cache.set(key, { key, mtimeMs, members: new Map(), problem: message.replace(/^team '[^']*': /, '') });
  }
}
