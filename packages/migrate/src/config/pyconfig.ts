import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parse } from 'yaml';
import { PYTHON_PROFILES } from './py-profiles.ts';

/**
 * Python AgentO's effective raw configuration (ADR 0029 decision 2), built the way Python built
 * it on every load: config.yaml, its `profile:` preset merged under it, `./` paths made
 * absolute, then runtime_overlay.json and mcp_clients.json merged on top
 * (spec 02 CFG-090..095, `core/config/runtime_overlay.py`). Read-only.
 */

export type Dict = Record<string, unknown>;

export interface PythonConfig {
  root: string;
  /** The merged raw dict the converter maps. */
  raw: Dict;
  /** What came from where, for the report. */
  sources: { configYaml: boolean; overlay: boolean; mcpFile: boolean; profile?: string; profileFrom?: 'instance' | 'shipped' | 'missing' };
  /** Runtime changes folded in (paths), and the ones Python itself would drop. */
  overlayApplied: string[];
  overlayDropped: string[];
  /** Python's secrets.env, parsed with Python's rules. Values never leave the converter except into the Node secret store. */
  secrets: Map<string, string>;
  /** Files Python could not read (corrupt JSON or YAML). */
  problems: string[];
}

export const isDict = (v: unknown): v is Dict => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Python's `_deep_merge`: override wins, mappings merge key by key, lists replace whole. */
export function deepMerge(base: Dict, over: Dict): Dict {
  const out: Dict = { ...base };
  for (const [k, v] of Object.entries(over)) {
    const b = out[k];
    out[k] = isDict(v) && isDict(b) ? deepMerge(b, v) : v;
  }
  return out;
}

/**
 * YAML as Python's `yaml.safe_load` reads it, except that integers beyond 2^53 (Discord ids)
 * stay exact, as strings: JavaScript numbers would round them.
 */
export function parsePythonYaml(text: string): unknown {
  const value: unknown = parse(text, { intAsBigInt: true, merge: true });
  const fix = (v: unknown): unknown => {
    if (typeof v === 'bigint') return v <= BigInt(Number.MAX_SAFE_INTEGER) && v >= BigInt(Number.MIN_SAFE_INTEGER) ? Number(v) : v.toString();
    if (Array.isArray(v)) return v.map(fix);
    if (isDict(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fix(x)]));
    return v;
  };
  return fix(value);
}

/** Python's `_parse_env_file`: KEY=VALUE, one pair of matching quotes stripped, no escapes. */
export function parsePythonDotenv(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const at = line.indexOf('=');
    if (at < 0) continue;
    const key = line.slice(0, at).trim();
    let val = line.slice(at + 1).trim();
    if (val.length >= 2 && (val[0] === '"' || val[0] === "'") && val.at(-1) === val[0]) val = val.slice(1, -1);
    if (key) out.set(key, val);
  }
  return out;
}

/** Python's `_resolve_relative_paths`: every string starting with `./` becomes absolute. */
export function resolvePythonPaths(value: unknown, base: string): unknown {
  if (typeof value === 'string') return value.startsWith('./') ? resolve(base, value.slice(2)) : value;
  if (Array.isArray(value)) return value.map((v) => resolvePythonPaths(v, base));
  if (isDict(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolvePythonPaths(v, base)]));
  return value;
}

// ── runtime_overlay.json paths: `a.b[sel].c`, dots inside [..] do not split ──

const SELECTOR = /^([^[\]]+)\[([^[\]]+)\]$/;
const UNSET = Symbol('unset');

export function splitPath(path: string): string[] {
  return path.split(/\.(?![^[]*\])/);
}

function findItem(items: unknown, sel: string): Dict | undefined {
  if (!Array.isArray(items)) return undefined;
  return items.find((i): i is Dict => isDict(i) && (i.id || i.name) === sel);
}

/** `name[id]` → `['name', 'id']`. */
function selector(part: string): [string, string] | undefined {
  const m = SELECTOR.exec(part);
  return m?.[1] !== undefined && m[2] !== undefined ? [m[1], m[2]] : undefined;
}

export function getPath(d: Dict, path: string): unknown {
  let cur: unknown = d;
  for (const part of splitPath(path)) {
    const m = selector(part);
    if (m) {
      if (!isDict(cur) || !(m[0] in cur)) return UNSET;
      cur = findItem(cur[m[0]], m[1]);
      if (cur === undefined) return UNSET;
      continue;
    }
    if (!isDict(cur) || !(part in cur)) return UNSET;
    cur = cur[part];
  }
  return cur;
}

/** Python's `_set_by_path`: makes missing maps; a selector never creates a list item. */
export function setPath(d: Dict, path: string, value: unknown): boolean {
  const parts = splitPath(path);
  let cur: Dict = d;
  for (const part of parts.slice(0, -1)) {
    const m = selector(part);
    let next: unknown;
    if (m) {
      next = findItem(cur[m[0]], m[1]);
      if (next === undefined) return false;
    } else {
      next = cur[part];
      if (!isDict(next)) {
        next = {};
        cur[part] = next;
      }
    }
    cur = next as Dict;
  }
  const last = parts.at(-1) ?? '';
  const m = selector(last);
  if (m) {
    const list = cur[m[0]];
    const item = findItem(list, m[1]);
    if (!item || !Array.isArray(list)) return false;
    // Python replaces the item wholesale.
    list[list.indexOf(item)] = isDict(value) ? { ...value } : {};
    return true;
  }
  cur[last] = value;
  return true;
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** `merge_overlay` + `merge_mcp_file` (CFG-091..094). Pure: returns a new dict. */
export function mergeRuntime(yamlRaw: Dict, overlay: Dict, mcpFile: Dict): { merged: Dict; applied: string[]; dropped: string[] } {
  const merged = structuredClone(yamlRaw);
  const applied: string[] = [];
  const dropped: string[] = [];
  const reset = isDict(yamlRaw.runtime_overlay) && yamlRaw.runtime_overlay.reset_on_change === false ? false : true;
  for (const entry of Array.isArray(overlay.field_overrides) ? overlay.field_overrides : []) {
    if (!isDict(entry) || typeof entry.path !== 'string') continue;
    const baseline = 'yaml_baseline' in entry ? entry.yaml_baseline : UNSET;
    const current = getPath(merged, entry.path);
    const unchanged = same(current, baseline) || (current === UNSET && (baseline === UNSET || baseline === null));
    if (unchanged || !reset) {
      if (setPath(merged, entry.path, entry.value)) applied.push(entry.path);
      else dropped.push(`${entry.path} (no list item matches)`);
    } else dropped.push(`${entry.path} (config.yaml changed since)`);
  }
  for (const [listPath, items] of Object.entries(isDict(overlay.list_additions) ? overlay.list_additions : {})) {
    const existing = getPath(merged, listPath);
    const list = Array.isArray(existing) ? existing : [];
    const keys = new Set(list.filter(isDict).map((e) => e.id || e.name));
    for (const item of Array.isArray(items) ? items : []) {
      if (!isDict(item)) continue;
      const key = item.id || item.name;
      if (keys.has(key)) {
        if (reset) dropped.push(`${listPath}[${String(key)}] (now also in config.yaml)`);
        continue;
      }
      list.push(item);
      applied.push(`${listPath}[${String(key)}]`);
    }
    setPath(merged, listPath, list);
  }
  for (const section of ['mcp_clients', 'worker_agents'] as const) {
    const list = Array.isArray(merged[section]) ? (merged[section] as unknown[]) : [];
    const byName = new Map(list.filter(isDict).map((e) => [e.name, e]));
    for (const item of Array.isArray(mcpFile[section]) ? (mcpFile[section] as unknown[]) : []) {
      if (!isDict(item)) continue;
      if (byName.has(item.name)) {
        if (reset) dropped.push(`${section}[${String(item.name)}] (now also in config.yaml)`);
        continue;
      }
      list.push(item);
      byName.set(item.name, item);
      applied.push(`${section}[${String(item.name)}]`);
    }
    const overrides = isDict(mcpFile.overrides) && isDict(mcpFile.overrides[section]) ? mcpFile.overrides[section] : {};
    for (const [name, fields] of Object.entries(overrides)) {
      const entry = byName.get(name);
      if (!entry) {
        dropped.push(`${section}[${name}] (override for a server that is gone)`);
        continue;
      }
      if (isDict(fields)) Object.assign(entry, fields);
      applied.push(`${section}[${name}] (override)`);
    }
    if (list.length || section in merged) merged[section] = list;
  }
  return { merged, applied, dropped };
}

function readJson(path: string, problems: string[]): Dict | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const v: unknown = JSON.parse(readFileSync(path, 'utf8'));
    return isDict(v) ? v : undefined;
  } catch (err) {
    problems.push(`${path} is not valid JSON (${err instanceof Error ? err.message : String(err)}); Python ignored it too`);
    return undefined;
  }
}

export function readPythonConfig(rootDir: string): PythonConfig {
  const root = resolve(rootDir);
  const problems: string[] = [];
  const file = join(root, 'config.yaml');
  let yamlRaw: Dict = {};
  const sources: PythonConfig['sources'] = { configYaml: existsSync(file), overlay: false, mcpFile: false };
  if (sources.configYaml) {
    try {
      const v = parsePythonYaml(readFileSync(file, 'utf8'));
      yamlRaw = isDict(v) ? v : {};
    } catch (err) {
      problems.push(`${file} could not be read (${err instanceof Error ? err.message : String(err)}); Python started with defaults`);
    }
  }
  // config.yaml → profile preset under it → ./ paths (config_loader.load_config).
  const name = typeof yamlRaw.profile === 'string' ? yamlRaw.profile.trim() : '';
  if (name) {
    sources.profile = name;
    const own = join(root, 'profiles', `${name}.yaml`);
    let text: string | undefined;
    if (existsSync(own)) {
      text = readFileSync(own, 'utf8');
      sources.profileFrom = 'instance';
    } else if (PYTHON_PROFILES[name] !== undefined) {
      text = PYTHON_PROFILES[name];
      sources.profileFrom = 'shipped';
    } else sources.profileFrom = 'missing';
    if (text !== undefined) {
      try {
        const preset = parsePythonYaml(text);
        if (isDict(preset)) yamlRaw = deepMerge(preset, yamlRaw);
      } catch (err) {
        problems.push(`profile '${name}' could not be read (${err instanceof Error ? err.message : String(err)}); Python loaded without it`);
      }
    }
  }
  yamlRaw = resolvePythonPaths(yamlRaw, root) as Dict;
  const overlay = readJson(join(root, 'runtime_overlay.json'), problems);
  const mcpFile = readJson(join(root, 'mcp_clients.json'), problems);
  sources.overlay = Boolean(overlay);
  sources.mcpFile = Boolean(mcpFile);
  const { merged, applied, dropped } = mergeRuntime(yamlRaw, overlay ?? {}, mcpFile ?? {});
  const secretsFile = join(root, 'secrets.env');
  const secrets = existsSync(secretsFile) ? parsePythonDotenv(readFileSync(secretsFile, 'utf8')) : new Map<string, string>();
  return { root, raw: merged, sources, overlayApplied: applied, overlayDropped: dropped, secrets, problems };
}

/** Python OAuth token files: `<root>/oauth_tokens/<safe name>.json` → `{tokens, client_info}`. */
export function readOAuthTokens(root: string): Map<string, Dict> {
  const dir = join(root, 'oauth_tokens');
  const out = new Map<string, Dict>();
  if (!existsSync(dir)) return out;
  for (const f of readdirSync(dir)) {
    if (!f.endsWith('.json')) continue;
    try {
      const v: unknown = JSON.parse(readFileSync(join(dir, f), 'utf8'));
      if (isDict(v)) out.set(f.slice(0, -5), v);
    } catch {
      // unreadable: Python could not use it either
    }
  }
  return out;
}

/** Python's `oauth_store._safe`: the file name of a connector. */
export const oauthFileName = (name: string): string => name.replace(/[^A-Za-z0-9_.-]+/g, '_');
