import type { ConfigImpact, PatchResult } from '@oneagento/contracts';
import { buildConfig } from './loader.ts';
import type { BuildResult, LayerName, LoadInput } from './loader.ts';
import type { Actor, OverlayEntry, OverlayStore } from './overlay.ts';
import { clone, deepEqual, flatten, getAt, isDict, isUnsafePath, matchGlob, setAt } from './paths.ts';
import type { Dict } from './paths.ts';
import type { ResolvedMeta, SchemaRegistry } from './schema.ts';
import { secretName, secretNameForPath, secretNamesIn } from './secrets.ts';
import type { SecretResolver } from './secrets.ts';
import type { ConfigIssue } from './sources.ts';

export interface ConfigSnapshot {
  readonly version: number;
  readonly values: Dict;
  get<T = unknown>(path: string): T;
}

export interface Explanation extends ResolvedMeta {
  path: string;
  value: unknown;
  /** Which layer set the effective value. */
  layer: LayerName;
  locked: boolean;
  /** Set when a restart-only key was changed at runtime: the value that applies after restart. */
  pendingRestart?: unknown;
}

export interface PatchOp {
  path: string;
  /** `undefined` removes the runtime change, restoring the configured value. */
  value: unknown;
  reason?: string;
}

export interface ConfigChange {
  path: string;
  before: unknown;
  after: unknown;
}

type Subscriber = { pattern: string; fn: (changes: ConfigChange[], snapshot: ConfigSnapshot) => void };

const IMPACT_ORDER: Record<ConfigImpact, number> = { live: 0, next_turn: 1, new_session: 2, restart: 3 };

export interface ConfigServiceOptions {
  registry: SchemaRegistry;
  store: OverlayStore;
  /** Re-reads the file side (instance file, profiles, env). Called on load and reload. */
  sources: () => Omit<LoadInput, 'overlay'>;
  now?: () => number;
  /** Called whenever the settings were read or changed, also when nothing is different now. */
  onBuilt?: () => void;
  /** When set, literal values written to secret keys are moved into a secret store. */
  secrets?: SecretResolver;
}

type Input = Omit<LoadInput, 'overlay'>;

/** What a re-read of the files did. */
export interface ReloadResult {
  /** Settings that are different now. */
  changed: string[];
  /** Settings in the files that take effect after a restart. */
  pendingRestart: string[];
  /** Not empty: files that could not be read. Everything stays as it was. */
  refused: ConfigIssue[];
}

/** What came from the other copies of the agent. */
export interface SyncResult {
  /** Settings that are different now. */
  changed: string[];
  /** Settings that take effect after a restart. */
  pendingRestart: string[];
  /** Changes this copy does not use, because its own file or environment says something else there. */
  skipped: string[];
}

/** The same input, which keeps every text it gave out: it can be built again after the files have changed. */
function remembering(input: Input): Input {
  const memo = <T>(get: ((name: string) => T) | undefined) => {
    const seen = new Map<string, T>();
    return get && ((name: string): T => {
      if (!seen.has(name)) seen.set(name, get(name));
      return seen.get(name) as T;
    });
  };
  return { ...input, profile: memo(input.profile), readFile: memo(input.readFile) };
}

/**
 * The live configuration. Readers take an immutable snapshot; writers go through `patch`,
 * which checks locks, who may change the key, and validity before storing a runtime change.
 *
 * A file that cannot be read later on (a typo, saved half-way, gone) never takes the settings of a running
 * agent away: without them its roles, sign-ins and locks would be the defaults. The last good ones stay.
 */
export class ConfigService {
  private readonly registry: SchemaRegistry;
  private readonly store: OverlayStore;
  private readonly sources: () => Omit<LoadInput, 'overlay'>;
  private readonly now: () => number;
  private readonly secrets?: SecretResolver;
  private readonly onBuilt?: () => void;
  private readonly subscribers = new Set<Subscriber>();
  private build!: BuildResult;
  /** What the settings in effect were built from, and what was unreadable in it already. */
  private good?: { input: Input; unreadable: ReadonlySet<string> };
  private refused: ConfigIssue[] = [];
  private live!: Dict;
  private boot?: Dict;
  private version = 0;
  private pending = new Map<string, unknown>();

  constructor(opts: ConfigServiceOptions) {
    this.registry = opts.registry;
    this.store = opts.store;
    this.sources = opts.sources;
    this.now = opts.now ?? Date.now;
    this.secrets = opts.secrets;
    this.onBuilt = opts.onBuilt;
    this.rebuild(false);
  }

  snapshot(): ConfigSnapshot {
    const values = this.live;
    return { version: this.version, values, get: <T>(path: string) => getAt(values, path) as T };
  }

  get<T = unknown>(path: string): T {
    return getAt(this.live, path) as T;
  }

  /** JSON Schema of every section, for schema-driven editors. */
  schema(): Record<string, Record<string, unknown>> {
    return this.registry.jsonSchemas();
  }

  /** One JSON Schema 2020-12 document for a whole agento.yaml (`config.schema.json`). */
  jsonSchema(): Record<string, unknown> {
    return this.registry.jsonSchema();
  }

  issues(): ConfigIssue[] {
    return [...this.refused.map((i) => ({ ...i, message: `${i.message}; the settings from before stay in use` })), ...this.build.issues];
  }

  /** Files and profiles that could not be read when the settings in effect were built: what they say is missing. */
  unreadable(): ConfigIssue[] {
    return this.build.unreadable.map((u) => u.issue);
  }

  profiles(): string[] {
    return [...this.build.profiles];
  }

  /**
   * Where the effective config comes from, for the startup line:
   * `/srv/agento.yaml (+ profile personal, + 2 from environment, + 1 runtime change)`.
   */
  describeSources(): string {
    const src = this.input();
    const parts = [
      ...this.build.profiles.map((p) => `profile ${p}`),
      ...this.build.includes.map((f) => `include ${f}`),
      ...(this.build.envKeys ? [`${this.build.envKeys} from environment`] : []),
      ...(this.build.overlay.applied.length ? [`${this.build.overlay.applied.length} runtime change${this.build.overlay.applied.length > 1 ? 's' : ''}`] : []),
    ];
    const head = src.instance?.source ?? 'no agento.yaml (defaults)';
    return parts.length ? `${head} (+ ${parts.join(', + ')})` : head;
  }

  locks(): string[] {
    const locks = getAt(this.build.config, 'locks');
    return Array.isArray(locks) ? locks.filter((l): l is string => typeof l === 'string') : [];
  }

  isLocked(path: string): boolean {
    return this.locks().some((pattern) => matchGlob(pattern, path));
  }

  explain(path: string): Explanation {
    const meta = this.registry.metaFor(path);
    const layer =
      this.build.provenance.get(path) ??
      [...this.build.provenance].find(([p]) => p.startsWith(`${path}.`) || p.startsWith(`${path}[`))?.[1] ??
      'default';
    return {
      ...meta,
      path,
      value: meta.secret ? redact(this.get(path)) : this.get(path),
      layer,
      locked: this.isLocked(path),
      ...(this.pending.has(path) ? { pendingRestart: meta.secret ? redact(this.pending.get(path)) : this.pending.get(path) } : {}),
    };
  }

  /** Applies runtime changes. Each op is accepted or rejected on its own; nothing throws. */
  patch(ops: readonly PatchOp[], actor: Actor): PatchResult {
    const applied: PatchResult['applied'] = [];
    const rejected: PatchResult['rejected'] = [];
    const accepted: OverlayEntry[] = [];
    const removals: string[] = [];

    for (const op of ops) {
      const meta = this.registry.metaFor(op.path);
      // A change to a section or list item is judged by every setting it changes inside, not
      // only by the path it names: a lock or an operator-only key below it holds too (spec 02 D-09).
      const leaves = this.changedLeaves(op);
      let reason = this.refusal(op, meta, actor);
      for (const leaf of leaves) {
        if (reason) break;
        const leafMeta = this.registry.metaFor(leaf);
        if (leafMeta.known) reason = this.refusal({ path: leaf, value: undefined }, leafMeta, actor);
        if (reason) reason = `${leaf}: ${reason}`;
      }
      if (reason) {
        rejected.push({ path: op.path, reason });
        continue;
      }
      // The impact of a change is that of the slowest setting it touches (spec 02 D-06).
      const impact = leaves.reduce<ConfigImpact>((worst, leaf) => {
        const m = this.registry.metaFor(leaf);
        return m.known && IMPACT_ORDER[m.impact] > IMPACT_ORDER[worst] ? m.impact : worst;
      }, meta.impact);
      if (op.value === undefined) {
        removals.push(op.path);
        applied.push({ path: op.path, impact });
        continue;
      }
      let value: unknown;
      try {
        value = this.moveSecrets(op.path, op.value);
      } catch (err) {
        rejected.push({ path: op.path, reason: err instanceof Error ? err.message : String(err) });
        continue;
      }
      const entry: OverlayEntry = {
        path: op.path, value: clone(value), baseline: clone(getAt(this.build.fileSide, op.path)), actor, reason: op.reason, createdAt: this.now(),
      };
      const invalid = this.validationError(entry);
      if (invalid) {
        rejected.push({ path: op.path, reason: invalid });
        continue;
      }
      accepted.push(entry);
      applied.push({ path: op.path, impact });
    }

    for (const path of removals) this.store.delete(path);
    for (const entry of accepted) this.store.put(entry);
    if (applied.length) this.rebuild(true);

    const impact = applied.reduce<ConfigImpact>((worst, a) => (IMPACT_ORDER[a.impact] > IMPACT_ORDER[worst] ? a.impact : worst), 'live');
    return { applied, rejected, impact, pendingRestart: [...this.pending.keys()] };
  }

  /**
   * Replaces literal values of secret keys — at `path` or anywhere inside the value, such as
   * the `api_key` of a whole provider entry — with references to the secret store.
   */
  private moveSecrets(path: string, value: unknown): unknown {
    if (typeof value === 'string') {
      // A value that already refers to the store (`Bearer ${secret:X}`) is not itself a secret.
      if (!this.secrets || value === '' || secretName(value) || secretNamesIn(value).length || !this.registry.metaFor(path).secret) return value;
      return this.secrets.store(secretNameForPath(path), value);
    }
    if (Array.isArray(value)) {
      return value.map((item, i) => this.moveSecrets(`${path}[${isDict(item) && typeof item.id === 'string' ? item.id : i}]`, item));
    }
    if (isDict(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, this.moveSecrets(path ? `${path}.${k}` : k, v)]));
    return value;
  }

  /** Discards runtime changes (all, or those under the given paths) and reloads. */
  reset(paths?: readonly string[]): void {
    if (!paths) this.store.clear();
    else for (const e of this.store.list()) if (paths.some((p) => matchGlob(p, e.path))) this.store.delete(e.path);
    this.rebuild(true);
  }

  /** Re-reads files and env (after a hand edit or SIGHUP) and notifies subscribers of changes. */
  reload(): ReloadResult {
    const changed = this.rebuild(true);
    return { changed, pendingRestart: [...this.pending.keys()], refused: [...this.refused] };
  }

  /** Takes over what other copies of this agent changed (they share the store). The files are not read again. */
  async sync(): Promise<SyncResult | undefined> {
    if (!(await this.store.refresh?.())) return undefined;
    const known = new Set(this.build.overlay.dropped.map((e) => e.path));
    const changed = this.rebuild(true, false);
    return { changed, pendingRestart: [...this.pending.keys()], skipped: this.build.overlay.dropped.map((e) => e.path).filter((p) => !known.has(p)) };
  }

  /** Waits until the changes made so far are stored, where other copies find them. */
  async saved(): Promise<void> {
    await this.store.flush?.();
  }

  /**
   * Deletes runtime changes the files have overridden. For an agent that starts to run; a command that only looks
   * may have been called without the environment the agent has, and must not take changes away from it.
   */
  dropOverridden(): void {
    if (!this.build.unreadable.length) for (const e of this.build.overlay.dropped) this.store.delete(e.path);
  }

  private input(): Input {
    return this.good?.input ?? this.sources();
  }

  /** Builds from the files as they are now, or from the last good ones if something can no longer be read. */
  private read(files: boolean): BuildResult {
    if (!files && this.good) return buildConfig(this.registry, { ...this.good.input, overlay: this.store.list() });
    const input = remembering(this.sources());
    const overlay = this.store.list();
    const built = buildConfig(this.registry, { ...input, overlay });
    const unreadable = [...built.unreadable];
    const before = this.good?.input.instance;
    if (before?.text.trim() && !input.instance?.text.trim()) {
      unreadable.push({ what: before.source, issue: { severity: 'error', source: before.source, message: 'the file is missing or empty', fix: 'put it back; to go back to the defaults, stop the agent first' } });
    }
    // What was unreadable from the start is known, and must not hold back the rest.
    const fresh = this.good ? unreadable.filter((u) => !this.good?.unreadable.has(u.what)) : [];
    this.refused = fresh.map((u) => u.issue);
    if (this.good && fresh.length) return buildConfig(this.registry, { ...this.good.input, overlay });
    this.good = { input, unreadable: new Set(unreadable.map((u) => u.what)) };
    return built;
  }

  /** Calls `fn` with the changes whose path matches `pattern` (see matchGlob). */
  subscribe(pattern: string, fn: Subscriber['fn']): () => void {
    const sub = { pattern, fn };
    this.subscribers.add(sub);
    return () => this.subscribers.delete(sub);
  }

  /** The settings below `op.path` whose value the change would alter (a removal: what they go back to). */
  private changedLeaves(op: PatchOp): string[] {
    const now = flatten(getAt(this.build.config, op.path), op.path);
    const without = () => buildConfig(this.registry, { ...this.input(), overlay: this.store.list().filter((e) => e.path !== op.path) }).config;
    const next = flatten(op.value === undefined ? getAt(without(), op.path) : op.value, op.path);
    const out: string[] = [];
    for (const path of new Set([...now.keys(), ...next.keys()])) {
      if (path !== op.path && !deepEqual(now.get(path), next.get(path))) out.push(path);
    }
    return out;
  }

  private refusal(op: PatchOp, meta: ResolvedMeta, actor: Actor): string | undefined {
    if (!meta.known || isUnsafePath(op.path)) return 'unknown setting';
    if (this.isLocked(op.path)) return 'locked by this deployment (config_locked)';
    if (meta.mutableBy === 'none') return 'this setting cannot be changed at runtime';
    if (actor.kind === 'agent') {
      if (meta.mutableBy === 'operator') return 'only an operator may change this setting';
      if (meta.mutableBy === 'agent_with_approval' && !actor.approved) return 'this change needs human approval';
    }
    return undefined;
  }

  private validationError(candidate: OverlayEntry): string | undefined {
    const others = this.store.list().filter((e) => e.path !== candidate.path);
    const trial = buildConfig(this.registry, { ...this.input(), overlay: [...others, candidate] });
    if (trial.overlay.orphaned.some((e) => e.path === candidate.path)) return 'the item this path refers to does not exist';
    // Cross-reference findings are not refusals: a change may be completed by the next one in the same patch.
    const problem = trial.issues.find((i) => i.severity !== 'info' && !i.rule && i.path && (i.path === candidate.path || i.path.startsWith(`${candidate.path}.`) || i.path.startsWith(`${candidate.path}[`)));
    return problem ? problem.message.replace(/; using the default.*$/, '') : undefined;
  }

  /** Returns the paths of the settings that are different now. */
  private rebuild(notify: boolean, files = true): string[] {
    const before = this.live;
    const used = new Set(this.build?.overlay.applied.map((e) => e.path));
    this.build = this.read(files);
    // A runtime change the file has since overridden is deleted, not skipped on every load (spec 02 D-17).
    // Only one that was in use here: another copy, whose file says something else, may go on using the rest.
    // A file that cannot be read has overridden nothing.
    if (!this.build.unreadable.length) for (const e of this.build.overlay.dropped) if (used.has(e.path)) this.store.delete(e.path);
    const effective = clone(this.build.config) as Dict;

    // Restart-only keys keep their boot value until the process restarts.
    this.pending = new Map();
    if (this.boot) {
      for (const [path, value] of flatten(effective)) {
        if (this.registry.metaFor(path).impact !== 'restart') continue;
        const bootValue = getAt(this.boot, path);
        if (deepEqual(bootValue, value)) continue;
        this.pending.set(path, value);
        setAt(effective, path, clone(bootValue));
      }
    }
    this.live = freeze(effective);
    this.boot ??= this.live;
    this.version++;
    if (!notify || !before) return [];

    const old = flatten(before);
    const next = flatten(this.live);
    const changes: ConfigChange[] = [];
    for (const path of new Set([...old.keys(), ...next.keys()])) {
      if (!deepEqual(old.get(path), next.get(path))) changes.push({ path, before: old.get(path), after: next.get(path) });
    }
    if (changes.length) this.tell(changes);
    try {
      this.onBuilt?.();
    } catch {
      // as with a subscriber
    }
    return changes.map((c) => c.path);
  }

  private tell(changes: ConfigChange[]): void {
    const snapshot = this.snapshot();
    for (const sub of this.subscribers) {
      const relevant = changes.filter((c) => matchGlob(sub.pattern, c.path));
      if (relevant.length === 0) continue;
      try {
        sub.fn(relevant, snapshot);
      } catch {
        // one failing subscriber must not stop the others
      }
    }
  }
}

function freeze<T>(v: T): T {
  if (typeof v === 'object' && v !== null && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const c of Object.values(v)) freeze(c);
  }
  return v;
}

function redact(value: unknown): unknown {
  if (value === undefined || value === null || value === '') return value;
  if (typeof value === 'string' && /^\$\{secret:[^}]+\}$/.test(value)) return value;
  return '***';
}
