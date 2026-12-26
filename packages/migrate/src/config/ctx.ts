import { isDict } from './pyconfig.ts';
import type { Dict } from './pyconfig.ts';

/**
 * Shared state of one config conversion (ADR 0029): the Python input, the Node document being
 * built, the secrets to carry, and the report. Mappers read Python values through `get` (Python's
 * loader defaults applied by the caller) and write Node values through `set`.
 */

/** `get('x', false)` reads a boolean, not the literal `false`. */
type Widen<T> = T extends boolean ? boolean : T extends string ? string : T extends number ? number : T;

export type NoteLevel = 'action' | 'warn' | 'info';

export interface ConfigNote {
  level: NoteLevel;
  /** The Python key the note is about. */
  key: string;
  text: string;
}

export class ConvertCtx {
  readonly raw: Dict;
  readonly root: string;
  /** Names in Python's secrets.env (never the values). */
  readonly secretNames: ReadonlySet<string>;
  readonly out: Dict = { apiVersion: 'agento/v1', kind: 'Instance' };
  readonly notes: ConfigNote[] = [];
  /** Secret names to copy from Python's secrets.env to Node's. */
  readonly copySecrets = new Set<string>();
  /** Literal secrets found in config.yaml: name → value, stored into Node's secrets. */
  readonly literalSecrets = new Map<string, string>();
  /** Secrets made up here (a webhook's signing secret): an existing value is kept as is. */
  readonly generatedSecrets = new Set<string>();
  readonly plugins = new Set<string>();
  /** Python model id (per registry) → Node model id. */
  readonly modelIds = new Map<string, string>();
  /** Python knowledge base id → Node id. */
  readonly kbIds = new Map<string, string>();
  /** Python MCP client / worker name → Node mcp.clients id. */
  readonly mcpIds = new Map<string, { id: string; kind: 'mcp' | 'worker' }>();
  /** Python agent_catalog name → Node agent id. */
  readonly agentIds = new Map<string, string>();
  /** Tool names the converted selectors mention (the CLI checks them against Node's tools). */
  readonly toolNames = new Set<string>();
  /** `agent.fallback_model_ids`, as Node model ids (written onto every agent). */
  agentFallback: string[] = [];
  /** Files to write into the Node instance (relative path → text). */
  readonly files = new Map<string, string>();

  constructor(raw: Dict, root: string, secretNames: ReadonlySet<string>) {
    this.raw = raw;
    this.root = root;
    this.secretNames = secretNames;
  }

  /** A Python value by dotted path; `fallback` when absent or null (Python's loader default). */
  get<T>(path: string, fallback: T): Widen<T> {
    let cur: unknown = this.raw;
    for (const part of path.split('.')) {
      if (!isDict(cur) || !(part in cur)) return fallback as Widen<T>;
      cur = cur[part];
    }
    return (cur === null || cur === undefined ? fallback : cur) as Widen<T>;
  }

  /** Whether the Python config sets this key at all. */
  has(path: string): boolean {
    let cur: unknown = this.raw;
    for (const part of path.split('.')) {
      if (!isDict(cur) || !(part in cur)) return false;
      cur = cur[part];
    }
    return cur !== null && cur !== undefined;
  }

  dict(path: string): Dict {
    const v = this.get<unknown>(path, {});
    return isDict(v) ? v : {};
  }

  /** Sets a Node value by dotted path (maps only). */
  set(path: string, value: unknown): void {
    if (value === undefined) return;
    const parts = path.split('.');
    let cur = this.out;
    for (const part of parts.slice(0, -1)) {
      const next = cur[part];
      if (!isDict(next)) cur[part] = {};
      cur = cur[part] as Dict;
    }
    cur[parts.at(-1) ?? path] = value;
  }

  note(level: NoteLevel, key: string, text: string): void {
    if (!this.notes.some((n) => n.key === key && n.text === text)) this.notes.push({ level, key, text });
  }

  /**
   * A Python secret field → a Node `${secret:NAME}` reference. `secret:NAME` keeps its name; a
   * literal still sitting in config.yaml goes into the Node secret store under `literalName`
   * (Python moved it there too) and never into agento.yaml. With no value, Python still used
   * `implicitName` when its secrets.env had it.
   */
  secret(value: unknown, literalName: string, implicitName?: string): string | undefined {
    if (typeof value === 'string' && value.startsWith('secret:')) {
      const name = value.slice('secret:'.length).trim();
      if (!name) return undefined;
      this.copySecrets.add(name);
      return `\${secret:${name}}`;
    }
    if (typeof value === 'string' && value.trim()) {
      if (!this.secretNames.has(literalName)) this.literalSecrets.set(literalName, value.trim());
      else this.copySecrets.add(literalName);
      return `\${secret:${literalName}}`;
    }
    if (implicitName && this.secretNames.has(implicitName)) {
      this.copySecrets.add(implicitName);
      return `\${secret:${implicitName}}`;
    }
    return undefined;
  }
}

/** Python `secret:NAME` (whole value) → `${secret:NAME}`; other strings unchanged. */
export function v2Secret(value: unknown): unknown {
  if (typeof value === 'string' && /^secret:[A-Za-z_][A-Za-z0-9_.-]*$/.test(value)) return `\${secret:${value.slice(7)}}`;
  return value;
}

export const str = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'bigint' ? String(v) : fallback);
export const num = (v: unknown, fallback: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() && Number.isFinite(Number(v)) ? Number(v) : fallback);
export const bool = (v: unknown, fallback: boolean): boolean => (typeof v === 'boolean' ? v : fallback);
export const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === undefined || v === null || v === '' ? [] : [v]);
export const strList = (v: unknown): string[] => list(v).map((x) => str(x)).filter(Boolean);
export const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
