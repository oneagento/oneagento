import { dirname, isAbsolute, resolve as resolvePath } from 'node:path';
import type { z } from 'zod';
import { applyOverlay } from './overlay.ts';
import type { OverlayEntry, OverlayResult } from './overlay.ts';
import { clone, deepMerge, flatten, getAt, isDict, itemId, joinPath, parsePath, setAt } from './paths.ts';
import type { Dict } from './paths.ts';
import type { SchemaRegistry } from './schema.ts';
import { secretNameForPath, secretNamesIn } from './secrets.ts';
import { envLayer, envProfile, parseYaml } from './sources.ts';
import type { ConfigIssue, ParsedYaml } from './sources.ts';

export type LayerName = 'default' | `profile:${string}` | 'file' | 'env' | 'runtime';

/** The config format this release reads. */
export const CONFIG_FORMAT = 'agento/v1';

/** Migrations from older formats to CONFIG_FORMAT, by apiVersion. None yet: agento/v1 is the first. */
export const CONFIG_MIGRATIONS: Record<string, (data: Dict) => Dict> = {};

export interface LoadInput {
  /** The instance file (`agento.yaml`). Missing file = empty config, not an error. */
  instance?: { text: string; source: string };
  /** Resolves a profile name to YAML text (instance profiles first, then built-in). */
  profile?: (name: string) => { text: string; source: string } | undefined;
  env?: Record<string, string | undefined>;
  readFile?: (path: string) => string | undefined;
  overlay?: readonly OverlayEntry[];
}

export interface BuildResult {
  /** Validated effective config. Deep-frozen. */
  config: Dict;
  /** Profiles + file + env, before runtime changes. Baseline for overlay drift checks. */
  fileSide: Dict;
  /** Leaf path → the layer that set it. Paths not listed come from schema defaults. */
  provenance: Map<string, LayerName>;
  issues: ConfigIssue[];
  /** Files and profiles nothing could be read from; their settings are missing in `config`. */
  unreadable: { what: string; issue: ConfigIssue }[];
  overlay: OverlayResult;
  profiles: string[];
  /** Files read through `include:`, as written. */
  includes: string[];
  /** Settings that came from `AGENTO__*` environment variables. */
  envKeys: number;
}

function deepFreeze<T>(v: T): T {
  if (typeof v === 'object' && v !== null && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const child of Object.values(v)) deepFreeze(child);
  }
  return v;
}

/** Turns a zod issue path (keys and array indexes) into a config path with `[id]` selectors. */
function toConfigPath(data: unknown, zodPath: readonly PropertyKey[]): string {
  const segments: string[] = [];
  let node: unknown = data;
  for (const key of zodPath) {
    if (typeof key === 'number' && Array.isArray(node)) {
      const item = node[key];
      segments.push(`[${itemId(item) ?? key}]`);
      node = item;
    } else {
      segments.push(String(key));
      node = isDict(node) ? node[String(key)] : undefined;
    }
  }
  return joinPath(segments);
}

function parentOf(data: Dict, zodPath: readonly PropertyKey[]): unknown {
  let parent: unknown = data;
  for (const key of zodPath.slice(0, -1)) parent = Array.isArray(parent) ? parent[Number(key)] : isDict(parent) ? parent[String(key)] : undefined;
  return parent;
}

/** What to take out for a wrong value at `zodPath`: the value, or the item around it when the value is missing (a required field). */
function removable(data: Dict, zodPath: readonly PropertyKey[]): readonly PropertyKey[] | undefined {
  for (let path = zodPath; path.length > 0; path = path.slice(0, -1)) {
    const parent = parentOf(data, path);
    const last = path.at(-1);
    if (Array.isArray(parent) && typeof last === 'number') return last < parent.length ? path : undefined;
    if (isDict(parent) && String(last) in parent) return path;
  }
  return undefined;
}

/** Later list entries first, and what is inside an entry before the entry: so no removal moves what another one names. */
function removalOrder(a: readonly PropertyKey[], b: readonly PropertyKey[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const [x, y] = [a[i], b[i]];
    if (x === y) continue;
    return typeof x === 'number' && typeof y === 'number' ? y - x : String(x) < String(y) ? -1 : 1;
  }
  return b.length - a.length;
}

function removeAll(data: Dict, targets: readonly (readonly PropertyKey[])[]): void {
  const seen = new Set<string>();
  for (const path of [...targets].sort(removalOrder)) {
    // One entry with two mistakes is still one entry.
    const key = JSON.stringify(path);
    if (seen.has(key)) continue;
    seen.add(key);
    const parent = parentOf(data, path);
    const last = path.at(-1);
    if (Array.isArray(parent)) parent.splice(Number(last), 1);
    else if (isDict(parent)) Reflect.deleteProperty(parent, String(last));
  }
}

/** Sets the value at a zod issue path, if its parent exists. */
function setByZodPath(data: Dict, zodPath: readonly PropertyKey[], value: unknown): boolean {
  const parent = parentOf(data, zodPath);
  const last = zodPath.at(-1);
  if (!isDict(parent) || last === undefined) return false;
  parent[String(last)] = value;
  return true;
}

/**
 * Validates without ever failing the load: each invalid value is removed so its schema
 * default applies, and reported. Security-marked keys are reported as errors.
 */
export function validateLenient(registry: SchemaRegistry, input: Dict): { value: Dict; issues: ConfigIssue[] } {
  const data = clone(input);
  const issues: ConfigIssue[] = [];
  const root = registry.root() as z.ZodType<Dict>;
  for (let round = 0; round < 100; round++) {
    const result = root.safeParse(data);
    if (result.success) return { value: result.data, issues };
    let progressed = false;
    // Taken out together after the loop: every issue names places in the data as it was checked.
    const out: (readonly PropertyKey[])[] = [];
    for (const issue of result.error.issues) {
      const path = toConfigPath(data, issue.path);
      const security = registry.metaFor(path).security;
      // Inside an atomic definition the whole entry goes, not just the bad value (spec 03 D22).
      let cut = -1;
      for (let i = 1; i < issue.path.length && cut < 0; i++) if (registry.isAtomic(toConfigPath(data, issue.path.slice(0, i)))) cut = i;
      const atomic = cut > 0 ? toConfigPath(data, issue.path.slice(0, cut)) : undefined;
      // An unreadable on/off switch turns its surface off, whatever the default (spec 02 D-14):
      // `enabled: "false"` must not leave a default-on shell running.
      const switchOff = !atomic && issue.path.at(-1) === 'enabled' && getAt(data, path) !== false;
      const parent = path.replace(/\.?enabled$/, '') || 'this section';
      // A real boolean refused by a rule of its section (two listeners on one port) is no quoting slip.
      const quoted = switchOff && typeof getAt(data, path) !== 'boolean';
      issues.push({
        severity: security || atomic || switchOff ? 'error' : 'warning',
        path,
        message: atomic
          ? `${issue.message}; ${atomic} is left out until this is fixed`
          : switchOff
            ? `${issue.message}; ${parent} is turned off until this is fixed${quoted ? ' (write true or false without quotes)' : ''}`
            : `${issue.message}; using the default${security ? ' (security setting — fix this value)' : ''}`,
        fix: quoted
          ? 'write enabled: true or enabled: false, without quotes'
          : switchOff
            ? `fix what the message names, or set ${path}: false`
            : `correct the value, or remove it to use the default (\`agento config explain ${path}\` shows what it takes)`,
      });
      if (switchOff) {
        if (setByZodPath(data, issue.path, false)) progressed = true;
        continue;
      }
      const target = removable(data, cut > 0 ? issue.path.slice(0, cut) : issue.path);
      if (target) out.push(target);
    }
    removeAll(data, out);
    if (out.length) progressed = true;
    if (!progressed) break;
  }
  issues.push({ severity: 'error', message: 'config could not be validated; running on defaults' });
  const fallback = root.safeParse({});
  return { value: fallback.success ? fallback.data : {}, issues };
}

/**
 * The whole pipeline: profiles → instance file → env → runtime overlay → validate.
 * Never throws. Every problem becomes an issue and the affected key falls back to a default.
 */
export function buildConfig(registry: SchemaRegistry, input: LoadInput): BuildResult {
  const issues: ConfigIssue[] = [];
  const unreadable: BuildResult['unreadable'] = [];
  const read = (text: string, source: string): ParsedYaml => {
    const parsed = parseYaml(text, source);
    issues.push(...parsed.issues);
    if (parsed.broken) unreadable.push({ what: source, issue: parsed.issues.find((i) => i.severity === 'error') as ConfigIssue });
    return parsed;
  };
  const missing = (what: string, issue: ConfigIssue) => {
    issues.push(issue);
    unreadable.push({ what, issue });
  };
  const provenance = new Map<string, LayerName>();
  const stamp = (data: unknown, layer: LayerName) => {
    for (const path of flatten(data).keys()) provenance.set(path, layer);
  };

  const instance = input.instance ? read(input.instance.text, input.instance.source) : undefined;
  let instanceData = instance?.data ?? {};

  // Format version: older formats are migrated; a format this release does not know is reported.
  const version = typeof instanceData.apiVersion === 'string' ? instanceData.apiVersion : CONFIG_FORMAT;
  if (version !== CONFIG_FORMAT) {
    const migrate = CONFIG_MIGRATIONS[version];
    const at = instance?.posOf('apiVersion');
    const where = { source: input.instance?.source, line: at?.line, column: at?.column };
    if (migrate) {
      instanceData = { ...migrate(instanceData), apiVersion: CONFIG_FORMAT };
      issues.push({ severity: 'info', path: 'apiVersion', message: `read as ${CONFIG_FORMAT} (migrated from ${version}); update apiVersion when convenient`, ...where, fix: `set apiVersion: ${CONFIG_FORMAT}` });
    } else {
      issues.push({ severity: 'error', path: 'apiVersion', message: `this release reads config format ${CONFIG_FORMAT}; '${version}' is not known — settings may be misread`, ...where, fix: `set apiVersion: ${CONFIG_FORMAT}, or use the release that wrote this file` });
    }
  }

  // `include:` fragments sit under the instance file: the file itself wins.
  const includes = (Array.isArray(instanceData.include) ? instanceData.include : []).filter((p): p is string => typeof p === 'string');
  let fragments: Dict = {};
  for (const rel of includes) {
    const base = input.instance?.source ? dirname(input.instance.source) : '.';
    const path = isAbsolute(rel) ? rel : resolvePath(base, rel);
    const text = input.readFile?.(path);
    if (text === undefined) {
      missing(path, { severity: 'error', path: 'include', message: `included file '${rel}' could not be read`, source: input.instance?.source, line: instance?.lineOf('include'), fix: `check the path (relative to ${input.instance?.source ?? 'agento.yaml'}) and that the file is readable` });
      continue;
    }
    const parsed = read(text, path);
    if (parsed.data.include !== undefined) issues.push({ severity: 'warning', path: 'include', message: `'${rel}' includes further files; only the instance file's include list is read`, source: path });
    const { include: _nested, ...data } = parsed.data;
    fragments = deepMerge(fragments, data) as Dict;
  }

  const fromEnv = envProfile(input.env ?? {});
  const rawProfile = fromEnv ?? instanceData.profile;
  const profiles = (Array.isArray(rawProfile) ? rawProfile : rawProfile === undefined ? [] : [rawProfile]).filter(
    (p): p is string => typeof p === 'string' && p.length > 0,
  );

  let fileSide: Dict = {};
  for (const name of profiles) {
    const found = input.profile?.(name);
    if (!found) {
      missing(`profile ${name}`, { severity: 'warning', path: 'profile', message: `unknown profile '${name}'; ignored`, ...(fromEnv === undefined ? { source: input.instance?.source, line: instance?.lineOf('profile') } : { source: 'env:AGENTO__PROFILE' }), fix: 'name a built-in profile (personal, public_chatbot, server_bot, sandbox, team_node) or a file in profiles/' });
      continue;
    }
    const parsed = read(found.text, found.source);
    fileSide = deepMerge(fileSide, parsed.data) as Dict;
    stamp(parsed.data, `profile:${name}`);
  }

  fileSide = deepMerge(fileSide, fragments) as Dict;
  stamp(fragments, 'file');
  fileSide = deepMerge(fileSide, instanceData) as Dict;
  stamp(instanceData, 'file');

  const env = envLayer(input.env ?? {}, fileSide, input.readFile ?? (() => undefined), registry);
  const envKeys = flatten(env.data).size;
  issues.push(...env.issues);
  fileSide = deepMerge(fileSide, env.data) as Dict;
  stamp(env.data, 'env');
  /** The variable that set `path`, or something above or below it. */
  const variable = (path: string): string => {
    const near = [...env.from].filter(([p]) => p === path || p.startsWith(`${path}.`) || p.startsWith(`${path}[`) || path.startsWith(`${p}.`) || path.startsWith(`${p}[`));
    return near.length ? `env:${(near.sort((a, b) => b[0].length - a[0].length)[0] as [string, string])[1]}` : 'env';
  };

  const resetOnChange = getAt(fileSide, 'runtime_overlay.reset_on_change') !== false;
  const overlay = applyOverlay(fileSide, input.overlay ?? [], resetOnChange);
  for (const e of overlay.applied) {
    for (const key of [...provenance.keys()]) if (key === e.path || key.startsWith(`${e.path}.`) || key.startsWith(`${e.path}[`)) provenance.delete(key);
    const leaves = flatten(e.value, e.path);
    if (leaves.size === 0) provenance.set(e.path, 'runtime');
    for (const path of leaves.keys()) provenance.set(path, 'runtime');
  }
  for (const e of overlay.dropped) {
    issues.push({ severity: 'info', path: e.path, message: 'runtime change not used: the file or the environment says something else than when it was made, and wins' });
  }
  for (const e of overlay.orphaned) {
    issues.push({ severity: 'info', path: e.path, message: 'runtime change ignored: the item it refers to no longer exists' });
  }

  for (const unknown of registry.unknownKeys(overlay.merged)) {
    const layer = provenance.get(unknown.path) ?? [...provenance].find(([p]) => p.startsWith(`${unknown.path}.`))?.[1];
    const plugin = registry.reservedBy(unknown.path);
    const pos = layer === 'file' ? instance?.posOf(unknown.path) : undefined;
    const where = { source: layer === 'file' ? input.instance?.source : layer === 'env' ? variable(unknown.path) : layer, line: pos?.line, column: pos?.column };
    if (plugin) {
      issues.push({ severity: 'warning', path: unknown.path, message: `settings for the plugin ${plugin}, which is not loaded; they do nothing until it is (\`agento plugin add ${plugin}\`)`, fix: `agento plugin add ${plugin}, or remove the section`, ...where });
      continue;
    }
    // Fail closed: a stray key beside an `enabled` switch may be that switch misspelled
    // (`enabeld: false` would leave a shell on), so the surface is turned off until it is fixed.
    // A near miss of a security setting is an error; the setting keeps its (safe) default.
    const segments = parsePath(unknown.path);
    const parent = joinPath(segments.slice(0, -1));
    const siblings = registry.declaredKeys(parent) ?? [];
    const nearSecurity = unknown.suggestion !== undefined && registry.metaFor(parent ? `${parent}.${unknown.suggestion}` : unknown.suggestion).security;
    const switchedOff = siblings.includes('enabled') && setAt(overlay.merged, parent ? `${parent}.enabled` : 'enabled', false);
    const hint = unknown.suggestion ? ` — did you mean '${unknown.suggestion}'?` : '';
    issues.push({
      severity: switchedOff || nearSecurity ? 'error' : 'warning',
      path: unknown.path,
      message: switchedOff
        ? `unknown setting${hint} ${parent} is turned off until this is fixed`
        : `unknown setting${hint}${nearSecurity ? ` ${unknown.suggestion} keeps its default` : ''}`,
      fix: unknown.suggestion ? `rename it to '${unknown.suggestion}', or remove it` : 'remove it (config.reference.yaml lists every setting)',
      ...where,
    });
  }

  const validated = validateLenient(registry, overlay.merged);
  for (const issue of validated.issues) {
    if (issue.path && provenance.get(issue.path) === 'file') {
      const pos = instance?.posOf(issue.path);
      issue.source = input.instance?.source;
      issue.line = pos?.line;
      issue.column = pos?.column;
    } else if (issue.path && provenance.get(issue.path) === 'env') issue.source = variable(issue.path);
    issues.push(issue);
  }

  // A secret written into a file in plain text (architecture 03 §6, spec 03 D11). Loading never
  // moves it (load is pure); `agento secrets set` does, and the file then holds a reference.
  for (const [path, value] of flatten(validated.value)) {
    if (typeof value !== 'string' || value === '' || secretNamesIn(value).length) continue;
    const layer = provenance.get(path);
    if (layer !== 'file' && !layer?.startsWith('profile:')) continue;
    if (!registry.metaFor(path).secret) continue;
    const pos = layer === 'file' ? instance?.posOf(path) : undefined;
    issues.push({
      severity: 'warning', path, message: 'a secret written in plain text in the config file',
      fix: `store it with \`agento secrets set ${secretNameForPath(path)} <value>\` and write \${secret:${secretNameForPath(path)}} here`,
      source: layer === 'file' ? input.instance?.source : layer, line: pos?.line, column: pos?.column,
    });
  }

  // Cross-references: things one section names that another must define.
  for (const [name, rule] of registry.crossRefs()) {
    try {
      for (const p of rule(validated.value as Dict)) issues.push({ severity: p.severity ?? 'warning', path: p.path, message: p.message, rule: name });
    } catch {
      issues.push({ severity: 'info', message: `config check '${name}' could not run` });
    }
  }

  return { config: deepFreeze(validated.value), fileSide, provenance, issues, unreadable, overlay, profiles, includes, envKeys };
}
