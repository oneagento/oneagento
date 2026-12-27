import { existsSync, lstatSync, mkdirSync, readlinkSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { UNTRUSTED_BY_DEFAULT, namesTool } from '@oneagento/contracts';
import type { PrincipalKind, TrustLevel } from '@oneagento/contracts';
import type { ToolDefinition } from '@oneagento/engine';

export class JailError extends Error {
  constructor(label: string, path: string, roots: string[]) {
    super(`Refusing to access ${label} '${path}': outside all allowed directories [${roots.join(', ')}].`);
    this.name = 'JailError';
  }
}

/** Where a symlink whose target does not exist points, or undefined for anything else. */
function danglingTarget(path: string): string | undefined {
  try {
    return lstatSync(path).isSymbolicLink() ? resolve(dirname(path), readlinkSync(path)) : undefined;
  } catch {
    return undefined;
  }
}

/** Never inside a root: what a symlink loop resolves to. */
const NOWHERE = '\0symlink-loop';

/**
 * Follows symlinks as far as the path exists, so a link cannot point out of the jail. A link
 * whose target does not exist yet is followed too: writing through it would create that target
 * (found by the jail property test).
 */
function realish(path: string, hops = 0): string {
  let current = path;
  const tail: string[] = [];
  for (;;) {
    if (existsSync(current)) return join(realpathSync(current), ...tail);
    const target = danglingTarget(current);
    if (target !== undefined) return hops >= 40 ? NOWHERE : realish(join(target, ...tail), hops + 1);
    const parent = dirname(current);
    if (parent === current) return path;
    tail.unshift(basename(current));
    current = parent;
  }
}

/**
 * The one filesystem policy every tool uses. A path is allowed only if, after resolving
 * symlinks, it lies inside one of the roots. No roots = unrestricted (personal machines
 * that opt in).
 */
export class Jail {
  readonly roots: string[];

  constructor(roots: string[], opts: { create?: boolean } = {}) {
    this.roots = roots.map((r) => {
      const abs = resolve(r);
      if (opts.create !== false) mkdirSync(abs, { recursive: true });
      return realish(abs);
    });
  }

  get restricted(): boolean {
    return this.roots.length > 0;
  }

  /** Where relative paths and new shells start. */
  get home(): string {
    return this.roots[0] ?? process.cwd();
  }

  contains(absolute: string): boolean {
    if (!this.restricted) return true;
    const real = realish(resolve(absolute));
    return this.roots.some((root) => real === root || real.startsWith(root + sep));
  }

  /**
   * Turns a model-supplied path into an absolute one and checks it. Relative paths resolve
   * against `cwd` when that is inside the jail, otherwise against the first root.
   */
  resolve(path: string, opts: { cwd?: string; label?: string } = {}): string {
    const expanded = path === '~' || path.startsWith('~/') ? join(homedir(), path.slice(1)) : path;
    const base = opts.cwd && this.contains(opts.cwd) ? opts.cwd : this.home;
    const absolute = isAbsolute(expanded) ? resolve(expanded) : resolve(base, expanded);
    if (!this.contains(absolute)) throw new JailError(opts.label ?? 'path', path, this.roots);
    return absolute;
  }
}

/** A folder name for a user id: the id itself when it is a plain name, else a hash of it. */
export function userFolder(userId: string): string {
  if (/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,63}$/.test(userId)) return userId;
  return `u_${createHash('sha256').update(userId).digest('hex').slice(0, 24)}`;
}

/**
 * Which jail a principal's tools get (spec 12 V04). Shared: everyone gets the
 * workspace roots. Per user (`workspace.per_user`): the instance owner keeps the roots, every
 * other user is confined to `<first root>/users/<user>`, created when first used. Engine turns
 * acting for a user (schedules, triggers) carry that user's id, so they get the same folder.
 */
export class WorkspaceJails {
  readonly base: Jail;
  private readonly perUser: () => boolean;
  private readonly owner: () => string;
  private readonly usersRoot: string;
  private readonly byUser = new Map<string, Jail>();

  constructor(base: Jail, opts: { perUser?: () => boolean; owner?: () => string; usersRoot?: string } = {}) {
    this.base = base;
    this.perUser = opts.perUser ?? (() => false);
    this.owner = opts.owner ?? (() => 'owner');
    this.usersRoot = opts.usersRoot ?? join(base.roots[0] ?? resolve('workspace'), 'users');
  }

  get isPerUser(): boolean {
    return this.perUser();
  }

  for(principal?: { userId: string; kind?: string }): Jail {
    if (!principal || !this.ownFolder(principal)) return this.base;
    let jail = this.byUser.get(principal.userId);
    if (!jail) {
      jail = new Jail([join(this.usersRoot, userFolder(principal.userId))]);
      this.byUser.set(principal.userId, jail);
    }
    return jail;
  }

  private ownFolder(p: { userId: string; kind?: string }): boolean {
    return this.perUser() && p.kind !== 'operator' && p.kind !== 'local' && p.userId !== this.owner();
  }

  /**
   * An outside caller (another agent, an API key, a visitor, a stranger in an open channel) reads
   * the answer themselves, so a file the agent reads for them has left the machine. They do not
   * reach the shared workspace; a folder of their own is theirs. Outside content in the owner's
   * conversations is another matter: the owner gets the answer.
   */
  closedTo(trust: TrustLevel, principal?: { userId?: string; kind?: PrincipalKind }): boolean {
    if (trust !== 'untrusted') return false;
    if (!principal?.userId) return true;
    const outside = principal.userId !== this.owner() || (principal.kind !== undefined && UNTRUSTED_BY_DEFAULT.has(principal.kind));
    return outside && !this.ownFolder({ ...principal, userId: principal.userId });
  }
}

/** For a tool that opens workspace files: offered to outside callers only if the agent's `trust.untrusted_tools` names it or its group. */
export function workspaceOpen(jails: WorkspaceJails, name: string, group: string): NonNullable<ToolDefinition['when']> {
  return (spec, { trust, principal }) => namesTool(spec.trust.untrustedTools, name, group) || !jails.closedTo(trust, principal);
}
