import { LineCounter, isMap, isScalar, parseDocument } from 'yaml';
import { UNSAFE_KEY, deepMerge, isDict, parsePath, setAt } from './paths.ts';
import type { Dict } from './paths.ts';

export type IssueSeverity = 'error' | 'warning' | 'info';

/** A problem found while loading config. Loading never throws; it returns these. */
export interface ConfigIssue {
  severity: IssueSeverity;
  path?: string;
  message: string;
  source?: string;
  line?: number;
  /** 1-based column, with `line`. */
  column?: number;
  /** What to do about it, in one line. */
  fix?: string;
  /** Set on findings of a cross-reference rule: reported, but never a reason to refuse a change. */
  rule?: string;
}

export interface ParsedYaml {
  data: Dict;
  issues: ConfigIssue[];
  /** Nothing of the text could be used. */
  broken: boolean;
  /** 1-based line of the key (or list item) at a path, when it can be found. */
  lineOf(path: string): number | undefined;
  /** 1-based line and column of the key (or list item) at a path. */
  posOf(path: string): { line: number; column: number } | undefined;
}

/** Parses YAML into a plain map. Malformed YAML yields an empty map plus an error issue. */
/** True when a value contains itself (a YAML alias inside its own anchor). */
function isCyclic(value: unknown, path: Set<object> = new Set()): boolean {
  if (typeof value !== 'object' || value === null) return false;
  if (path.has(value)) return true;
  path.add(value);
  const cyclic = Object.values(value).some((v) => isCyclic(v, path));
  path.delete(value);
  return cyclic;
}

/** Removes `__proto__` keys at any depth; true when there were any. */
function dropUnsafeKeys(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  let found = Object.hasOwn(value, UNSAFE_KEY);
  if (found) Reflect.deleteProperty(value, UNSAFE_KEY);
  for (const v of Object.values(value)) if (dropUnsafeKeys(v)) found = true;
  return found;
}

export function parseYaml(text: string, source: string): ParsedYaml {
  const lineCounter = new LineCounter();
  const doc = parseDocument(text, { lineCounter, prettyErrors: true });
  const issues: ConfigIssue[] = doc.errors.map((e) => ({
    severity: 'error' as const, source, line: e.linePos?.[0]?.line, column: e.linePos?.[0]?.col, message: e.message.split('\n')[0] ?? 'invalid YAML',
    fix: 'fix the YAML syntax here (indentation, a missing colon or closing bracket); nothing in this file is read until it parses',
  }));
  let data: unknown;
  let broken = doc.errors.length > 0;
  try {
    data = doc.errors.length ? {} : doc.toJS();
  } catch (err) {
    issues.push({ severity: 'error', source, message: err instanceof Error ? err.message : String(err) });
    data = {};
    broken = true;
  }
  if (data === null || data === undefined) data = {};
  if (isCyclic(data)) {
    // `a: &x {b: *x}` makes a value that contains itself; every walk over it would never end.
    issues.push({ severity: 'error', source, message: 'an alias (*name) refers to the value it is inside; the file is ignored' });
    data = {};
    broken = true;
  }
  if (dropUnsafeKeys(data)) issues.push({ severity: 'error', source, message: `'${UNSAFE_KEY}' is not a setting name; it is ignored`, fix: 'remove it' });
  if (!isDict(data)) {
    issues.push({ severity: 'error', source, message: 'top level must be a mapping (key: value)' });
    data = {};
    broken = true;
  }

  // Points at the key, not the value: a block value starts on the next line.
  const posOf = (path: string): { line: number; column: number } | undefined => {
    let node: unknown = doc.contents;
    let at: unknown;
    for (const seg of parsePath(path)) {
      if (!node) return undefined;
      if (seg.startsWith('[')) {
        const id = seg.slice(1, -1);
        node = ((node as { items?: unknown[] }).items ?? []).find((item) => isMap(item) && (item.get('id') === id || item.get('name') === id));
        at = node;
      } else if (isMap(node)) {
        const pair = node.items.find((p) => (isScalar(p.key) ? String(p.key.value) : String(p.key)) === seg);
        if (!pair) return undefined;
        at = pair.key;
        node = pair.value;
      } else return undefined;
    }
    const range = (at as { range?: [number, number, number] } | undefined)?.range;
    if (!range) return undefined;
    const { line, col } = lineCounter.linePos(range[0]);
    return { line, column: col };
  };
  const lineOf = (path: string): number | undefined => posOf(path)?.line;
  return { data: data as Dict, issues, broken, lineOf, posOf };
}

const ENV_PREFIX = 'AGENTO__';

/** The profiles named in the environment, which win over the ones in the file. */
export function envProfile(env: Record<string, string | undefined>): unknown {
  const raw = env[`${ENV_PREFIX}PROFILE`];
  return raw ? parseEnvValue(raw) : undefined;
}

function parseEnvValue(raw: string): unknown {
  const t = raw.trim();
  if (t === '') return '';
  if (/^(true|false|null|-?\d+(\.\d+)?)$/.test(t) || t.startsWith('[') || t.startsWith('{')) {
    try {
      return JSON.parse(t);
    } catch {
      return raw;
    }
  }
  return raw;
}

/** What the schema knows about a path; the registry has it. */
export interface EnvSchema {
  accepts(path: string, value: unknown): boolean | undefined;
  namesAt(path: string): 'settings' | 'names' | 'verbatim' | 'items' | 'values';
}

/** The value of a variable as the setting takes it: `4711` stays text where text is expected. */
function envValueFor(raw: string, path: string, schema: EnvSchema | undefined): unknown {
  const value = parseEnvValue(raw);
  if (value === raw || schema?.accepts(path, value) !== false) return value;
  if (schema.accepts(path, raw)) return raw;
  const texts = Array.isArray(value) ? value.map((v: unknown) => (typeof v === 'number' ? String(v) : v)) : value;
  return schema.accepts(path, texts) ? texts : value;
}

/**
 * `AGENTO__SECTION__KEY=value` → `section.key`. Double underscore separates levels; names
 * are lower-cased. A list entry is addressed by its id:
 * `AGENTO__MODELS__primary__MODEL` → `models[primary].model`. In a map with free names a name that
 * is there already is found in any case; a new environment variable or header keeps its case.
 * `AGENTO__X__Y_FILE=/run/secrets/y` reads the value from that file (Docker secrets).
 * A variable for one setting wins over one for the whole section, in whatever order they come.
 */
export function envLayer(
  env: Record<string, string | undefined>,
  fileSide: Dict,
  readFile: (path: string) => string | undefined,
  schema?: EnvSchema,
): { data: Dict; issues: ConfigIssue[]; from: Map<string, string> } {
  const data: Dict = {};
  const issues: ConfigIssue[] = [];
  /** Path → the variable that set it, so a problem can name it. */
  const from = new Map<string, string>();
  const variables = Object.entries(env)
    .flatMap(([name, raw]) => (name.startsWith(ENV_PREFIX) && raw !== undefined ? [{ name, raw, parts: name.slice(ENV_PREFIX.length).split('__').filter(Boolean) }] : []))
    .sort((a, b) => a.parts.length - b.parts.length);
  for (const { name, raw, parts } of variables) {
    let text = raw;
    const last = parts.at(-1);
    const fromFile = last?.endsWith('_FILE') === true && last !== '_FILE';
    if (fromFile) {
      parts[parts.length - 1] = last.slice(0, -'_FILE'.length);
      const content = readFile(raw);
      if (content === undefined) {
        issues.push({ severity: 'warning', source: `env:${name}`, message: `file '${raw}' could not be read` });
        continue;
      }
      text = content.replace(/\r?\n$/, '');
    }
    if (parts.length === 0) continue;

    let path = '';
    let problem: string | undefined;
    let cursor: unknown = Object.keys(data).length ? deepMerge(fileSide, data) : fileSide;
    for (const part of parts) {
      const names = schema?.namesAt(path) ?? 'settings';
      const key = part.toLowerCase();
      if (names === 'values') {
        problem = 'this list has plain values: give all of it as JSON, such as ["a", "b"]';
        break;
      }
      if (Array.isArray(cursor) || names === 'items') {
        const item = (Array.isArray(cursor) ? cursor : []).find((i) => isDict(i) && [i.id, i.name].some((n) => typeof n === 'string' && n.toLowerCase() === key));
        if (!item && /^\d+$/.test(part)) {
          problem = `list entries are named by their id, not by their place: there is no entry '${part}' in ${path}`;
          break;
        }
        const id = isDict(item) ? (item.id ?? item.name) : part;
        path += `[${String(id)}]`;
        cursor = item;
        continue;
      }
      const there = names !== 'settings' && isDict(cursor) ? Object.keys(cursor).find((k) => k.toLowerCase() === key) : undefined;
      // `POSITIONS__AGENT` means `agent`; a name typed with small letters was meant that way.
      const spelt = there ?? (names === 'verbatim' || (names === 'names' && part !== part.toUpperCase()) ? part : key);
      path += path ? `.${spelt}` : spelt;
      cursor = isDict(cursor) ? cursor[spelt] : undefined;
    }
    // Build the same shape under `data`, reusing list items by id so merges line up.
    if (!problem && !setEnvPath(data, path, fromFile ? text : envValueFor(text, path, schema))) problem = 'could not be applied';
    if (problem) issues.push({ severity: 'warning', source: `env:${name}`, path, message: problem });
    else from.set(path, name);
  }
  return { data, issues, from };
}

function setEnvPath(root: Dict, path: string, value: unknown): boolean {
  const segments = parsePath(path);
  let node: Dict = root;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i] as string;
    const next = segments[i + 1];
    const last = i === segments.length - 1;
    if (seg.startsWith('[')) return false; // handled when visiting the list key below
    if (next?.startsWith('[')) {
      const id = next.slice(1, -1);
      const list = (Array.isArray(node[seg]) ? node[seg] : (node[seg] = [])) as Dict[];
      let item = list.find((x) => x.id === id);
      if (!item) { item = { id }; list.push(item); }
      if (i + 1 === segments.length - 1) return false; // a whole list item cannot be set from env
      node = item;
      i++;
      continue;
    }
    if (last) return setAt(node, seg, value);
    if (!isDict(node[seg])) node[seg] = {};
    node = node[seg] as Dict;
  }
  return false;
}
