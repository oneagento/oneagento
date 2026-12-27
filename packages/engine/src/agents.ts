import { readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { z } from 'zod';
import { meta } from '@oneagento/config';
import type { SchemaRegistry } from '@oneagento/config';
import { AgentSpec, TOOL_ALIASES, camelizeKeys, resolveCatalog } from '@oneagento/contracts';
import type { AgentSpecInput, CatalogIssue } from '@oneagento/contracts';

type AnyDef = { type: string; innerType?: z.ZodType; shape?: Record<string, z.ZodType> };
const defOf = (s: z.ZodType): AnyDef => (s as unknown as { def: AnyDef }).def;
const snake = (key: string) => key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

/**
 * The config-side shape of an agent entry, made from `AgentSpec` so the reference and JSON
 * Schema list every field (spec 03 D22): snake_case keys, nothing defaulted (defaults would
 * hide what `extends` inherits), objects open to the camelCase spellings. Unknown keys are
 * still reported by `resolveCatalog`, which leaves the agent out.
 */
function entrySchema(schema: z.ZodType): z.ZodType {
  let inner = schema;
  while (['default', 'optional', 'prefault', 'nullable'].includes(defOf(inner).type) && defOf(inner).innerType) inner = defOf(inner).innerType as z.ZodType;
  const def = defOf(inner);
  if (def.type !== 'object' || !def.shape) return inner;
  return z.looseObject(Object.fromEntries(Object.entries(def.shape).map(([k, v]) => [snake(k), entrySchema(v).optional()])));
}

export const AgentEntry = (entrySchema(AgentSpec) as z.ZodObject).extend({ id: AgentSpec.shape.id });

export function registerAgentsSchema(registry: SchemaRegistry): void {
  registry.section(
    'agents',
    z
      .object({
        default: z.string().default('assistant').meta(meta({ description: 'Agent used when nothing else selects one.' })),
        catalog: z
          // Atomic: a bad value drops the whole agent instead of defaulting it (a default can be looser).
          .array(AgentEntry.meta(meta({ atomic: true })))
          .default([])
          .meta(meta({ description: 'Agent definitions. Each entry may extend another by id.' })),
      })
      .prefault({})
      .meta(meta({ impact: 'next_turn', mutableBy: 'operator' })),
  );
  // Names an agent entry uses that must exist elsewhere: found at load, not at the tool call.
  registry.crossRef('agent-references', (config) => {
    const catalog = ((config.agents as { catalog?: Record<string, unknown>[] } | undefined)?.catalog ?? []).map((e) => camelizeKeys(e) as AgentSpecInput);
    const agents = new Set(['assistant', ...catalog.map((e) => e.id)]);
    const models = Array.isArray(config.models) ? new Set((config.models as { id: string }[]).map((m) => m.id)) : undefined;
    const out: { path: string; message: string }[] = [];
    for (const e of catalog) {
      if (e.escalateTo && !agents.has(e.escalateTo)) out.push({ path: `agents.catalog[${e.id}].escalate_to`, message: `escalates to agent '${e.escalateTo}', which is not defined in agents.catalog` });
      for (const s of e.subAgents?.specs ?? []) if (!agents.has(s)) out.push({ path: `agents.catalog[${e.id}].sub_agents.specs`, message: `names agent '${s}', which is not defined in agents.catalog` });
      // An old tool name still matches (TOOL_ALIASES), but say so: the migrator would have rewritten it (spec 07 D8).
      for (const [where, sel] of [['tools', e.tools], ['trust.untrusted_tools', e.trust?.untrustedTools]] as const) {
        for (const list of ['names', 'exclude', 'always'] as const) {
          for (const n of (sel as Record<string, unknown> | undefined)?.[list] as unknown[] | undefined ?? []) {
            if (typeof n === 'string' && TOOL_ALIASES[n]) out.push({ path: `agents.catalog[${e.id}].${where}.${list}`, message: `'${n}' is the old name of '${TOOL_ALIASES[n]}'; it still works, but write '${TOOL_ALIASES[n]}'` });
          }
        }
      }
      if (!models) continue;
      if (e.model?.id && !models.has(e.model.id)) out.push({ path: `agents.catalog[${e.id}].model.id`, message: `uses model '${e.model.id}', which is not registered under models` });
      for (const f of e.model?.fallback ?? []) if (!models.has(f)) out.push({ path: `agents.catalog[${e.id}].model.fallback`, message: `fallback '${f}' is not a registered model` });
    }
    return out;
  }, 'engine');
}

interface ConfigReader {
  get<T = unknown>(path: string): T;
}

/** The built-in agent used when the config defines none: unrestricted, default budget. */
const BUILTIN_ASSISTANT = AgentSpec.parse({ id: 'assistant' });

/**
 * Agent definitions, read from live config on every lookup so an edit applies to the next
 * turn. A broken entry is reported and skipped; the rest of the catalog still works.
 */
export class AgentCatalog {
  private readonly config: ConfigReader;
  private readonly baseDir: string | undefined;
  private readonly builtins = new Map<string, () => AgentSpecInput>();
  private cacheKey?: unknown;
  private cache?: { specs: Map<string, AgentSpec>; issues: CatalogIssue[] };

  /** `baseDir` (the instance folder) is where relative `instruction_file` paths start. */
  constructor(config: ConfigReader, opts: { baseDir?: string } = {}) {
    this.config = config;
    this.baseDir = opts.baseDir;
  }

  private load(): { specs: Map<string, AgentSpec>; issues: CatalogIssue[] } {
    const raw = this.config.get<{ id: string; extends?: string }[] | undefined>('agents.catalog') ?? [];
    if (this.cache && this.cacheKey === raw) return this.cache;
    const resolved = resolveCatalog(raw);
    this.readInstructionFiles(resolved);
    if (!resolved.specs.has('assistant')) resolved.specs.set('assistant', BUILTIN_ASSISTANT);
    this.cacheKey = raw;
    this.cache = resolved;
    return resolved;
  }

  /**
   * `instruction_file` is read once, when the catalog is (re)loaded, and replaces `instruction`
   * (including one inherited through `extends`). An agent whose file cannot be read is not
   * loaded: running it without its instruction could leave it less restricted than written.
   */
  private readInstructionFiles(resolved: { specs: Map<string, AgentSpec>; issues: CatalogIssue[] }): void {
    for (const [id, spec] of resolved.specs) {
      if (!spec.instructionFile) continue;
      const path = isAbsolute(spec.instructionFile) || !this.baseDir ? spec.instructionFile : resolve(this.baseDir, spec.instructionFile);
      try {
        resolved.specs.set(id, { ...spec, instruction: readFileSync(path, 'utf8').trim() });
      } catch (err) {
        resolved.specs.delete(id);
        resolved.issues.push({ id, message: `instruction_file '${spec.instructionFile}' cannot be read (${(err as NodeJS.ErrnoException).code ?? String(err)}); the agent is not loaded` });
      }
    }
  }

  /**
   * An agent a feature provides (the heartbeat's): built on every lookup, so it follows that
   * feature's live settings. An entry with the same id in `agents.catalog` replaces it.
   */
  define(id: string, build: () => AgentSpecInput): void {
    this.builtins.set(id, build);
  }

  private builtin(id: string): AgentSpec | undefined {
    const build = this.builtins.get(id);
    if (!build) return undefined;
    try {
      return AgentSpec.parse({ ...build(), id });
    } catch {
      return undefined;
    }
  }

  get defaultId(): string {
    const id = this.config.get<string | undefined>('agents.default') ?? 'assistant';
    return this.load().specs.has(id) ? id : 'assistant';
  }

  has(id: string): boolean {
    return this.load().specs.has(id) || this.builtins.has(id);
  }

  ids(): string[] {
    return [...new Set([...this.load().specs.keys(), ...this.builtins.keys()])];
  }

  /** The agent for a session. A session whose agent was removed runs as the default. */
  get(id: string): AgentSpec {
    const { specs } = this.load();
    return specs.get(id) ?? this.builtin(id) ?? specs.get(this.defaultId) ?? BUILTIN_ASSISTANT;
  }

  /**
   * What keeps agents from loading. An agent the config already left out (`leftOut`, from
   * {@link leftOutByConfig}) is reported there, once; here only what follows from it is said,
   * pointing at that config problem.
   */
  problems(leftOut: ReadonlySet<string> = new Set()): { path: string; message: string }[] {
    const see = '(see the config problem)';
    const out = this.load().issues.map((i) => {
      const missing = /^extends unknown agent '(.*)'$/.exec(i.message)?.[1];
      return { path: `agents.catalog[${i.id}]`, message: missing !== undefined && leftOut.has(missing) ? `extends agent '${missing}', which the config left out ${see}; not loaded either` : i.message };
    });
    const configured = this.config.get<string | undefined>('agents.default');
    if (configured && !this.load().specs.has(configured)) {
      out.push({ path: 'agents.default', message: leftOut.has(configured) ? `the config left out agent '${configured}' ${see}; using 'assistant'` : `agent '${configured}' is not defined; using 'assistant'` });
    }
    return out;
  }
}

/** Ids of the `agents.catalog` entries the config left out (an atomic entry with a bad value). */
export function leftOutByConfig(issues: readonly { path?: string; message: string }[]): Set<string> {
  const out = new Set<string>();
  for (const i of issues) {
    const id = /^agents\.catalog\[([^\]]+)\]/.exec(i.path ?? '')?.[1];
    if (id !== undefined && i.message.includes(`agents.catalog[${id}] is left out`)) out.add(id);
  }
  return out;
}
