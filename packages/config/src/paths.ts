/**
 * Config paths: dot-separated keys; `list[id]` addresses the item of an identified list
 * whose `id` (or `name`) equals `id`. Dots inside `[...]` do not split.
 *   models[primary].params.temperature
 */
export type Dict = Record<string, unknown>;

export function isDict(v: unknown): v is Dict {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * `__proto__` is never a setting: writing through it would change the prototype every object in
 * the process shares. Paths and data that name it are refused, wherever they come from.
 */
export const UNSAFE_KEY = '__proto__';
export const isUnsafePath = (path: string): boolean => parsePath(path).includes(UNSAFE_KEY);

/** Splits a path into segments; a selector becomes its own `[id]` segment. */
export function parsePath(path: string): string[] {
  const out: string[] = [];
  let buf = '';
  let depth = 0;
  for (const ch of path) {
    if (ch === '[') {
      if (depth === 0 && buf) { out.push(buf); buf = ''; }
      depth++;
      buf += ch;
    } else if (ch === ']') {
      depth--;
      buf += ch;
      if (depth === 0) { out.push(buf); buf = ''; }
    } else if (ch === '.' && depth === 0) {
      if (buf) { out.push(buf); buf = ''; }
    } else buf += ch;
  }
  if (buf) out.push(buf);
  return out;
}

export function joinPath(segments: readonly string[]): string {
  return segments.reduce((acc, s) => (s.startsWith('[') ? acc + s : acc ? `${acc}.${s}` : s), '');
}

const selectorOf = (segment: string): string | undefined => (segment.startsWith('[') && segment.endsWith(']') ? segment.slice(1, -1) : undefined);

export function itemId(item: unknown): string | undefined {
  if (!isDict(item)) return undefined;
  if (typeof item.id === 'string') return item.id;
  if (typeof item.name === 'string') return item.name;
  return undefined;
}

/** A list whose every item is an object with a string `id` or `name`. Merged item by item. */
export function isIdentifiedList(v: unknown): v is Dict[] {
  return Array.isArray(v) && v.length > 0 && v.every((i) => itemId(i) !== undefined);
}

function step(node: unknown, segment: string): unknown {
  const sel = selectorOf(segment);
  if (sel !== undefined) return Array.isArray(node) ? node.find((i) => itemId(i) === sel) : undefined;
  // Own keys only: `server.constructor` is an unknown setting, not a function.
  return isDict(node) && Object.hasOwn(node, segment) ? node[segment] : undefined;
}

export function getAt(root: unknown, path: string): unknown {
  return parsePath(path).reduce(step, root);
}

/**
 * Sets a value, creating missing maps on the way. A selector that matches no list item
 * sets nothing and returns false: a path never creates a list item.
 */
export function setAt(root: Dict, path: string, value: unknown): boolean {
  const segments = parsePath(path);
  if (segments.includes(UNSAFE_KEY)) return false;
  let node: unknown = root;
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i] as string;
    let next = step(node, seg);
    if (next === undefined || next === null) {
      if (selectorOf(seg) !== undefined || !isDict(node)) return false;
      const nextSeg = segments[i + 1] as string;
      if (selectorOf(nextSeg) !== undefined) return false;
      next = {};
      node[seg] = next;
    }
    node = next;
  }
  const last = segments.at(-1);
  if (last === undefined) return false;
  const sel = selectorOf(last);
  if (sel !== undefined) {
    if (!Array.isArray(node)) return false;
    const idx = node.findIndex((i) => itemId(i) === sel);
    if (idx < 0) return false;
    node[idx] = value;
    return true;
  }
  if (!isDict(node)) return false;
  node[last] = value;
  return true;
}

export function deleteAt(root: Dict, path: string): boolean {
  const segments = parsePath(path);
  const parent = segments.slice(0, -1).reduce(step, root as unknown);
  const last = segments.at(-1);
  if (last === undefined) return false;
  const sel = selectorOf(last);
  if (sel !== undefined) {
    if (!Array.isArray(parent)) return false;
    const idx = parent.findIndex((i) => itemId(i) === sel);
    if (idx < 0) return false;
    parent.splice(idx, 1);
    return true;
  }
  if (!isDict(parent) || !Object.hasOwn(parent, last)) return false;
  Reflect.deleteProperty(parent, last);
  return true;
}

/** Leaf paths with values. Identified lists expand by id; other arrays are leaves. */
export function flatten(value: unknown, prefix = ''): Map<string, unknown> {
  const out = new Map<string, unknown>();
  const walk = (v: unknown, path: string) => {
    if (isDict(v)) {
      const keys = Object.keys(v);
      if (keys.length === 0 && path) out.set(path, v);
      for (const k of keys) walk(v[k], path ? `${path}.${k}` : k);
    } else if (isIdentifiedList(v)) {
      for (const item of v) walk(item, `${path}[${itemId(item)}]`);
    } else if (path) out.set(path, v);
  };
  walk(value, prefix);
  return out;
}

/**
 * Glob over paths: `*` matches one segment, `**` matches any number (including none).
 * A pattern also matches everything beneath the path it names: `security` covers
 * `security.bind_host`.
 */
export function matchGlob(pattern: string, path: string): boolean {
  const p = parsePath(pattern);
  const s = parsePath(path);
  const go = (i: number, j: number): boolean => {
    if (i === p.length) return true; // pattern exhausted: covers the subtree
    const seg = p[i];
    if (seg === '**') {
      if (i === p.length - 1) return true;
      for (let k = j; k <= s.length; k++) if (go(i + 1, k)) return true;
      return false;
    }
    if (j >= s.length) return false;
    if (seg === '*' || seg === s[j] || (seg === '[*]' && s[j]?.startsWith('['))) return go(i + 1, j + 1);
    return false;
  };
  return go(0, 0);
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  if (isDict(a) && isDict(b)) {
    const ka = Object.keys(a);
    return ka.length === Object.keys(b).length && ka.every((k) => deepEqual(a[k], b[k]));
  }
  return false;
}

export function clone<T>(v: T): T {
  return v === undefined ? v : (structuredClone(v) as T);
}

/** Over wins. Maps merge key by key; identified lists merge by id; everything else replaces. */
export function deepMerge(base: unknown, over: unknown): unknown {
  if (isDict(base) && isDict(over)) {
    const out: Dict = { ...base };
    for (const [k, v] of Object.entries(over)) if (k !== UNSAFE_KEY) out[k] = Object.hasOwn(base, k) ? deepMerge(base[k], v) : clone(v);
    return out;
  }
  if (isIdentifiedList(base) && isIdentifiedList(over)) {
    const out = base.map((i) => clone(i));
    for (const item of over) {
      const idx = out.findIndex((i) => itemId(i) === itemId(item));
      if (idx >= 0) out[idx] = deepMerge(out[idx], item) as Dict;
      else out.push(clone(item));
    }
    return out;
  }
  return clone(over);
}
