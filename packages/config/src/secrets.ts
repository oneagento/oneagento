import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { isDict, parsePath } from './paths.ts';

const REF = /^\$\{secret:([A-Za-z_][A-Za-z0-9_.-]*)\}$/;

export function secretName(value: unknown): string | undefined {
  return typeof value === 'string' ? REF.exec(value)?.[1] : undefined;
}

/** Every `${secret:NAME}` inside a string, whole or embedded. */
export function secretNamesIn(value: unknown): string[] {
  return typeof value === 'string' ? [...value.matchAll(/\$\{secret:([A-Za-z_][A-Za-z0-9_.-]*)\}/g)].map((m) => m[1] as string) : [];
}

export function secretReference(name: string): string {
  return `\${secret:${name}}`;
}

/** `models[primary].api_key` → `MODELS_PRIMARY_API_KEY`. */
export function secretNameForPath(path: string): string {
  return parsePath(path)
    .map((s) => s.replace(/^\[|\]$/g, ''))
    .join('_')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .toUpperCase();
}

/** One place secrets can come from. Stores are consulted in order; the first hit wins. */
export interface SecretStore {
  readonly name: string;
  readonly writable: boolean;
  /** Where values are kept, for display (a file path); unset for memory and environment. */
  readonly location?: string;
  get(name: string): string | undefined;
  set?(name: string, value: string): void;
  delete?(name: string): boolean;
  /** Names only, never values. */
  list?(): string[];
}

/** Process environment. Also honours `NAME_FILE=/path` (Docker secrets). */
export class EnvSecretStore implements SecretStore {
  readonly name = 'env';
  readonly writable = false;
  private readonly env: Record<string, string | undefined>;
  private readonly readFile: (path: string) => string | undefined;

  constructor(env: Record<string, string | undefined> = process.env, readFile: (path: string) => string | undefined = readIfExists) {
    this.env = env;
    this.readFile = readFile;
  }

  get(name: string): string | undefined {
    const direct = this.env[name];
    if (direct !== undefined && direct !== '') return direct;
    const file = this.env[`${name}_FILE`];
    return file ? this.readFile(file)?.replace(/\r?\n$/, '') : undefined;
  }
}

function readIfExists(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

function parseDotenv(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim().replace(/^export\s+/, '');
    let value = line.slice(eq + 1).trim();
    if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
      const quote = value[0];
      value = value.slice(1, -1);
      if (quote === '"') value = value.replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    }
    out.set(key, value);
  }
  return out;
}

function formatDotenv(values: Map<string, string>): string {
  const lines = [...values].map(([k, v]) => `${k}="${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`);
  return lines.join('\n') + (lines.length ? '\n' : '');
}

/** A dotenv file in the instance directory, readable by the owner only. */
export class FileSecretStore implements SecretStore {
  readonly name = 'file';
  readonly writable = true;
  private readonly path: string;
  /** Parsed file, kept until its mtime or size changes: lookups happen per secret reference (spec 02 D-22). */
  private cache?: { stamp: string; values: Map<string, string> };

  constructor(path: string) {
    this.path = path;
  }

  get location(): string {
    return this.path;
  }

  private read(): Map<string, string> {
    let stamp: string;
    try {
      const st = statSync(this.path);
      stamp = `${st.mtimeMs}:${st.size}:${st.ino}`;
    } catch {
      this.cache = undefined;
      return new Map();
    }
    if (this.cache?.stamp !== stamp) this.cache = { stamp, values: parseDotenv(readFileSync(this.path, 'utf8')) };
    return this.cache.values;
  }

  private write(values: Map<string, string>): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, formatDotenv(values), { mode: 0o600 });
    renameSync(tmp, this.path);
    this.cache = undefined;
    try {
      chmodSync(this.path, 0o600);
    } catch {
      // best effort on filesystems without POSIX modes
    }
  }

  get(name: string): string | undefined {
    return this.read().get(name);
  }
  set(name: string, value: string): void {
    const values = new Map(this.read());
    values.set(name, value);
    this.write(values);
  }
  delete(name: string): boolean {
    const values = new Map(this.read());
    const had = values.delete(name);
    if (had) this.write(values);
    return had;
  }
  list(): string[] {
    return [...this.read().keys()];
  }
}

export class MemorySecretStore implements SecretStore {
  readonly name = 'memory';
  readonly writable = true;
  private readonly values: Map<string, string>;

  constructor(initial: Record<string, string> = {}) {
    this.values = new Map(Object.entries(initial));
  }
  get(name: string): string | undefined {
    return this.values.get(name);
  }
  set(name: string, value: string): void {
    this.values.set(name, value);
  }
  delete(name: string): boolean {
    return this.values.delete(name);
  }
  list(): string[] {
    return [...this.values.keys()];
  }
}

export type SecretLookup = { ok: true; value: string } | { ok: false; name: string };

/**
 * Resolves `${secret:NAME}` references at the moment a value is used, so secrets never sit
 * in config snapshots, API responses or logs.
 */
export class SecretResolver {
  private readonly stores: SecretStore[];

  constructor(stores: SecretStore[]) {
    this.stores = stores;
  }

  lookup(name: string): string | undefined {
    for (const store of this.stores) {
      const v = store.get(name);
      if (v !== undefined && v !== '') return v;
    }
    return undefined;
  }

  /** A reference resolves to its secret; any other string is returned as it is. */
  resolve(value: string | undefined): SecretLookup | undefined {
    if (value === undefined || value === '') return undefined;
    const name = secretName(value);
    if (!name) return { ok: true, value };
    const found = this.lookup(name);
    return found === undefined ? { ok: false, name } : { ok: true, value: found };
  }

  /**
   * Replaces every `${secret:NAME}` inside a string, for values such as `Bearer ${secret:TOKEN}`.
   * Missing names are left out of the result and listed.
   */
  interpolate(value: string): { value: string; missing: string[] } {
    const missing: string[] = [];
    const out = value.replace(/\$\{secret:([A-Za-z_][A-Za-z0-9_.-]*)\}/g, (_m, name: string) => {
      const found = this.lookup(name);
      if (found === undefined) missing.push(name);
      return found ?? '';
    });
    return { value: out, missing };
  }

  /** Stores a secret in the first writable store and returns the reference to put in config. */
  store(name: string, value: string): string {
    const target = this.stores.find((s) => s.writable && s.set);
    if (!target?.set) throw new Error('no writable secret store is configured');
    target.set(name, value);
    return secretReference(name);
  }

  /**
   * A secret the instance makes for itself (signing keys): the existing value, or a new random
   * one stored on first use so it survives restarts. Undefined when nothing can be stored.
   */
  ensure(name: string): string | undefined {
    const existing = this.lookup(name);
    if (existing) return existing;
    try {
      const created = randomBytes(32).toString('hex');
      this.store(name, created);
      return created;
    } catch {
      return undefined;
    }
  }

  /** Where `store()` puts new secrets, for display. */
  writableLocation(): string | undefined {
    return this.stores.find((s) => s.writable)?.location;
  }

  remove(name: string): boolean {
    return this.stores.some((s) => s.writable && s.delete?.(name));
  }

  /** Names from every store that can list, with the store that holds each. Never values. */
  names(): { name: string; store: string }[] {
    const seen = new Map<string, string>();
    for (const s of this.stores) for (const n of s.list?.() ?? []) if (!seen.has(n)) seen.set(n, s.name);
    return [...seen].map(([name, store]) => ({ name, store }));
  }

  /** The values of every secret a config tree refers to; register these for redaction. */
  referenced(config: unknown): string[] {
    const out: string[] = [];
    const walk = (v: unknown) => {
      if (typeof v === 'string') {
        for (const name of secretNamesIn(v)) {
          const value = this.lookup(name);
          if (value) out.push(value);
        }
      } else if (Array.isArray(v)) v.forEach(walk);
      else if (isDict(v)) Object.values(v).forEach(walk);
    };
    walk(config);
    return out;
  }

  /** References in a config tree that no store can resolve. */
  missing(config: unknown): { path: string; name: string }[] {
    const out: { path: string; name: string }[] = [];
    const walk = (v: unknown, path: string) => {
      if (typeof v === 'string') {
        for (const name of secretNamesIn(v)) if (this.lookup(name) === undefined) out.push({ path, name });
      } else if (Array.isArray(v)) v.forEach((item, i) => walk(item, `${path}[${isDict(item) && typeof item.id === 'string' ? item.id : i}]`));
      else if (isDict(v)) for (const [k, c] of Object.entries(v)) walk(c, path ? `${path}.${k}` : k);
    };
    walk(config, '');
    return out;
  }
}

/** Masks known secret values wherever they appear in text (logs, tool output, events). */
export class Redactor {
  private values: string[] = [];

  /** Values shorter than 6 characters are ignored: masking them would mangle ordinary text. */
  add(...values: (string | undefined)[]): void {
    for (const v of values) if (v && v.length >= 6 && !this.values.includes(v)) this.values.push(v);
    this.values.sort((a, b) => b.length - a.length);
  }

  text(input: string): string {
    let out = input;
    for (const v of this.values) if (out.includes(v)) out = out.split(v).join('***');
    return out;
  }

  deep<T>(input: T): T {
    if (typeof input === 'string') return this.text(input) as T;
    if (Array.isArray(input)) return input.map((v) => this.deep(v)) as T;
    if (isDict(input)) return Object.fromEntries(Object.entries(input).map(([k, v]) => [k, this.deep(v)])) as T;
    return input;
  }
}
