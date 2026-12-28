import { z } from 'zod';
import type { ConfigImpact } from '@oneagento/contracts';
import { UNSAFE_KEY, parsePath } from './paths.ts';

export type MutableBy = 'none' | 'operator' | 'agent_with_approval' | 'agent';

/** Declared once per key (or inherited from the nearest ancestor that declares it). */
export interface ConfigMeta {
  /** What a change needs before it takes effect. Unknown keys are treated as `restart`. */
  impact?: ConfigImpact;
  /** Who may change it at runtime. Default: operator. */
  mutableBy?: MutableBy;
  /** Value is a secret: write-only in APIs, redacted in logs. */
  secret?: boolean;
  /**
   * A map (env, headers) whose entries are secrets when their name looks like one (token, key,
   * authorization, ...): literal values written there are moved to the secret store (spec 02 D-08).
   */
  secretKeys?: boolean;
  /** Posture rule this key can trip. */
  risk?: string;
  /** Invalid values fall back to the default and are reported as errors, not warnings. */
  security?: boolean;
  /**
   * On a list item or object: an invalid value anywhere inside drops the whole thing instead of
   * falling back to that value's default. For definitions where a default is looser than what
   * was written (an agent losing a tool restriction).
   */
  atomic?: boolean;
  description?: string;
}

export interface ResolvedMeta {
  impact: ConfigImpact;
  mutableBy: MutableBy;
  secret: boolean;
  security: boolean;
  risk?: string;
  description?: string;
  /** False when the path is not declared by any schema. */
  known: boolean;
}

/** Names of env variables and headers that hold credentials. */
export const SECRET_KEY_NAME = /key|token|secret|password|passwd|auth|credential|cookie/i;

/** Helper: `key: z.string().default('x').meta(meta({ impact: 'live' }))`. */
export function meta(m: ConfigMeta): Record<string, unknown> {
  return { ...m };
}

/** A `${secret:NAME}` reference or a literal that the secrets layer will move into a store. */
export function secretRef(description?: string) {
  return z.string().optional().meta(meta({ secret: true, mutableBy: 'operator', description }));
}

const WRAPPERS = new Set(['optional', 'default', 'prefault', 'nullable', 'readonly', 'catch', 'nonoptional']);

interface AnyDef { type: string; catchall?: z.ZodType; innerType?: z.ZodType; shape?: Record<string, z.ZodType>; element?: z.ZodType; valueType?: z.ZodType; in?: z.ZodType }
const defOf = (s: z.ZodType): AnyDef => (s as unknown as { def: AnyDef }).def;

/** Peels optional/default/… wrappers, collecting metadata from each layer (outermost wins). */
function unwrap(schema: z.ZodType): { inner: z.ZodType; meta: ConfigMeta } {
  let current = schema;
  let found: ConfigMeta = {};
  for (;;) {
    const m = z.globalRegistry.get(current) as ConfigMeta | undefined;
    if (m) found = { ...m, ...found };
    const def = defOf(current);
    if (WRAPPERS.has(def.type) && def.innerType) current = def.innerType;
    else if (def.type === 'pipe' && def.in) current = def.in;
    else return { inner: current, meta: found };
  }
}

/** A schema that accepts keys it does not list (a loose object, or any value at all). */
function acceptsAnyKey(schema: z.ZodType): boolean {
  const def = defOf(schema) as AnyDef & { catchall?: z.ZodType };
  if (def.type === 'unknown' || def.type === 'any') return true;
  return def.type === 'object' && def.catchall !== undefined && defOf(def.catchall).type !== 'never';
}

function child(schema: z.ZodType, segment: string): z.ZodType | undefined {
  const def = defOf(schema);
  if (segment.startsWith('[')) return def.type === 'array' ? def.element : undefined;
  if (segment === UNSAFE_KEY) return undefined;
  if (def.type === 'object') return def.shape && Object.hasOwn(def.shape, segment) ? def.shape[segment] : undefined;
  if (def.type === 'record') return def.valueType;
  return undefined;
}

/**
 * Holds every config section. Core and plugins each register their own section; the root
 * schema, metadata lookup, env mapping and docs are all derived from this one place.
 */
/** A check across sections (a position naming a model that is not registered, …). Returns problems. */
export type CrossRefRule = (config: Record<string, unknown>) => { path: string; message: string; severity?: 'error' | 'warning' }[];

export class SchemaRegistry {
  private readonly sections = new Map<string, { schema: z.ZodType; owner: string }>();
  private readonly rules = new Map<string, { rule: CrossRefRule; owner: string }>();
  private readonly reserved = new Map<string, string>();
  private cachedRoot?: z.ZodType;

  /**
   * Names a section an optional plugin owns, so that while the plugin is not loaded its
   * settings are reported as belonging to it rather than as typos (ADR 0020).
   */
  reserve(key: string, plugin: string): void {
    this.reserved.set(key, plugin);
  }

  /** The plugin that owns a section no loaded package registers, if one is known. */
  reservedBy(key: string): string | undefined {
    return this.sections.has(key) ? undefined : this.reserved.get(key);
  }

  /** Adds a cross-reference rule, run after validation on the effective config. */
  crossRef(name: string, rule: CrossRefRule, owner = 'core'): void {
    this.rules.set(name, { rule, owner });
  }

  crossRefs(): [string, CrossRefRule][] {
    return [...this.rules].map(([name, r]) => [name, r.rule]);
  }

  /** Registers a top-level section. A section must accept `{}` (every key defaulted or optional). */
  section(key: string, schema: z.ZodType, owner = 'core'): void {
    const existing = this.sections.get(key);
    if (existing && existing.owner !== owner) throw new Error(`config section '${key}' is already registered by '${existing.owner}'`);
    this.sections.set(key, { schema, owner });
    this.cachedRoot = undefined;
  }

  remove(owner: string): void {
    for (const [key, s] of this.sections) if (s.owner === owner) this.sections.delete(key);
    for (const [name, r] of this.rules) if (r.owner === owner) this.rules.delete(name);
    this.cachedRoot = undefined;
  }

  keys(): string[] {
    return [...this.sections.keys()];
  }

  /** JSON Schema of each section, keyed by section name (input shapes: defaults are optional). */
  jsonSchemas(): Record<string, Record<string, unknown>> {
    const out: Record<string, Record<string, unknown>> = {};
    for (const [key, s] of this.sections) {
      const { $schema: _drop, ...schema } = z.toJSONSchema(s.schema, { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>;
      out[key] = schema;
    }
    return out;
  }

  root(): z.ZodType {
    if (!this.cachedRoot) {
      const shape: Record<string, z.ZodType> = {};
      for (const [key, s] of this.sections) shape[key] = s.schema;
      this.cachedRoot = z.object(shape);
    }
    return this.cachedRoot;
  }

  /** Metadata for a path, inheriting from ancestors; the deepest declaration wins. */
  metaFor(path: string): ResolvedMeta {
    let schema: z.ZodType | undefined = this.root();
    let acc: ConfigMeta = {};
    let known = true;
    let keyedSecret = false;
    for (const segment of parsePath(path)) {
      if (!schema) { known = false; break; }
      const { inner } = unwrap(schema);
      const next: z.ZodType | undefined = child(inner, segment);
      // Inside an open object the key is allowed; it takes its metadata from the nearest declared ancestor.
      if (!next) { known = acceptsAnyKey(inner); break; }
      // An entry of a `secretKeys` map is secret by its name.
      keyedSecret = acc.secretKeys === true && SECRET_KEY_NAME.test(segment);
      const { meta: m } = unwrap(next);
      acc = { ...acc, ...m, secretKeys: (m as ConfigMeta).secretKeys ?? false };
      schema = next;
    }
    return {
      impact: known ? acc.impact ?? 'restart' : 'restart',
      mutableBy: acc.mutableBy ?? 'operator',
      secret: (acc.secret ?? false) || keyedSecret,
      security: acc.security ?? false,
      risk: acc.risk,
      description: acc.description,
      known,
    };
  }

  /** Whether the schema at exactly this path (not an ancestor) is declared `atomic`. */
  isAtomic(path: string): boolean {
    let schema: z.ZodType | undefined = this.root();
    let last: ConfigMeta = {};
    for (const segment of parsePath(path)) {
      if (!schema) return false;
      const next: z.ZodType | undefined = child(unwrap(schema).inner, segment);
      if (!next) return false;
      last = unwrap(next).meta;
      schema = next;
    }
    return last.atomic === true;
  }

  private schemaAt(path: string): { schema: z.ZodType; meta: ConfigMeta } | undefined {
    let at: z.ZodType = this.root();
    for (const segment of parsePath(path)) {
      const next = child(unwrap(at).inner, segment);
      if (!next) return undefined;
      at = next;
    }
    return { schema: at, meta: unwrap(at).meta };
  }

  /** Whether the setting at `path` takes this value; undefined when no schema declares it. */
  accepts(path: string, value: unknown): boolean | undefined {
    return this.schemaAt(path)?.schema.safeParse(value).success;
  }

  /**
   * How the names one level below `path` are written: `settings` (declared, lower case), `names`
   * (a map somebody fills in), `verbatim` (names of another program, such as environment
   * variables), `items` (a list whose entries have an id) or `values` (a list of plain values).
   */
  namesAt(path: string): 'settings' | 'names' | 'verbatim' | 'items' | 'values' {
    const found = path ? this.schemaAt(path) : undefined;
    if (!found) return 'settings';
    const def = defOf(unwrap(found.schema).inner);
    if (def.type === 'array') return def.element && defOf(unwrap(def.element).inner).type === 'object' ? 'items' : 'values';
    if (def.type === 'record') return found.meta.secretKeys ? 'verbatim' : 'names';
    return 'settings';
  }

  /** The keys an object at `path` declares, if it is a declared object. */
  declaredKeys(path: string): string[] | undefined {
    let schema: z.ZodType | undefined = this.root();
    for (const segment of parsePath(path)) {
      if (!schema) return undefined;
      schema = child(unwrap(schema).inner, segment);
    }
    if (!schema) return undefined;
    const def = defOf(unwrap(schema).inner);
    return def.type === 'object' && def.shape ? Object.keys(def.shape) : undefined;
  }

  /**
   * One JSON Schema (draft 2020-12) for a whole agento.yaml, for editors (`config.schema.json`).
   * Input shapes: keys with defaults are optional.
   */
  jsonSchema(): Record<string, unknown> {
    // Closed objects say so, so an editor flags a misspelt key as the loader does; open ones
    // (`additionalProperties: {}`) stay open.
    const close = (node: unknown): void => {
      if (Array.isArray(node)) return node.forEach(close);
      if (typeof node !== 'object' || node === null) return;
      const o = node as Record<string, unknown>;
      if (o.type === 'object' && o.properties && !('additionalProperties' in o)) o.additionalProperties = false;
      Object.values(o).forEach(close);
    };
    const properties = this.jsonSchemas();
    close(properties);
    return { $schema: 'https://json-schema.org/draft/2020-12/schema', title: 'agento.yaml', type: 'object', properties, additionalProperties: false };
  }

  /** Keys present in the data that no schema declares, with a did-you-mean suggestion. */
  unknownKeys(data: unknown): { path: string; suggestion?: string }[] {
    const out: { path: string; suggestion?: string }[] = [];
    const walk = (schema: z.ZodType, value: unknown, path: string) => {
      const { inner } = unwrap(schema);
      const def = defOf(inner);
      if (def.type === 'object' && def.shape && typeof value === 'object' && value !== null && !Array.isArray(value)) {
        const known = Object.keys(def.shape);
        for (const [k, v] of Object.entries(value)) {
          const sub = Object.hasOwn(def.shape, k) ? def.shape[k] : undefined;
          const p = path ? `${path}.${k}` : k;
          if (sub) walk(sub, v, p);
          // An open object (catchall) takes extra keys on purpose: its owner validates them.
          else if (!def.catchall) out.push({ path: p, suggestion: closest(k, known) });
        }
      } else if (def.type === 'array' && def.element && Array.isArray(value)) {
        value.forEach((item, i) => {
          const id = typeof item === 'object' && item !== null ? ((item as Record<string, unknown>).id ?? (item as Record<string, unknown>).name) : undefined;
          walk(def.element as z.ZodType, item, `${path}[${typeof id === 'string' ? id : i}]`);
        });
      } else if (def.type === 'record' && def.valueType && typeof value === 'object' && value !== null) {
        for (const [k, v] of Object.entries(value)) walk(def.valueType, v, path ? `${path}.${k}` : k);
      }
    };
    walk(this.root(), data, '');
    return out;
  }
}

function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0] as number;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = row[j] as number;
      row[j] = Math.min(tmp + 1, (row[j - 1] as number) + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return row[b.length] as number;
}

export function closest(key: string, candidates: string[]): string | undefined {
  let best: string | undefined;
  let bestD = Infinity;
  for (const c of candidates) {
    const d = distance(key, c);
    if (d < bestD) { best = c; bestD = d; }
  }
  return bestD <= Math.max(2, Math.floor(key.length / 3)) ? best : undefined;
}
