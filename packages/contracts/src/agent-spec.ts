import { z } from 'zod';
import { MemoryMode } from './principal.ts';
import { ToolSelector } from './tool.ts';
import { TrustLevel } from './message.ts';

export const AgentSpec = z.object({
  id: z.string().regex(/^[a-z][a-z0-9_-]*$/, 'lowercase letters, digits, _ and - only').describe('Name of the agent.'),
  extends: z.string().describe('Start from another agent and change only what is written here. A list written here replaces the other agent\'s.').optional(),
  description: z.string().describe('What the agent is for, in a line. Other agents and people choose by it.').optional(),
  instruction: z.string().describe('The system prompt: who the agent is and how it should work.').optional(),
  instructionFile: z.string().describe('Read the system prompt from this file instead, relative to the instance folder.').optional(),
  model: z
    .object({
      position: z.string().describe('Which entry of positions it uses (default agent).').optional(),
      id: z.string().describe('A model by id, instead of a position.').optional(),
      fallback: z.array(z.string()).describe('Models to try, in order, when its own fails.').default([]),
    })
    .default({ fallback: [] }),
  tools: ToolSelector.default({}),
  skills: z.union([z.literal('all'), z.array(z.string())]).describe('Skills it may use: all, or a list of names.').default('all'),
  knowledge: z.union([z.literal('all'), z.literal('none'), z.array(z.string())]).describe('Knowledge bases it may search: all, none, or a list of ids.').default('all'),
  /** Narrows the caller's memory access while this agent works; never widens it. */
  memory: z.object({ mode: MemoryMode.describe('Narrows the caller\'s access to long-term memory (private, read_only, none); it never widens it.').default('private') }).default({ mode: 'private' }),
  trust: z
    .object({
      default: TrustLevel.describe('`untrusted`: every turn of this agent runs with the tools of untrusted_tools only, whoever is asking.').default('trusted'),
      untrustedTools: ToolSelector.describe('Tools for outside content and outside callers (other agents, API keys, visitors). Default: those that only read and are of low risk. Outside callers get the file tools only if this names them or `file_ops`, or they have a folder of their own (workspace.per_user).').optional(),
    })
    .default({ default: 'trusted' }),
  budget: z
    .object({
      maxSteps: z.number().int().positive().describe('Model calls one turn may make; the last one must answer.').default(50),
      maxTokensPerTurn: z.number().int().positive().describe('Tokens one turn may use, sub-agents included; past it the agent must answer.').optional(),
      maxToolCalls: z.number().int().positive().describe('Tool calls one turn may make; past it the agent must answer.').optional(),
      timeoutS: z.number().positive().describe('Seconds one turn may take; it is stopped when they have passed.').optional(),
    })
    .default({ maxSteps: 50 }),
  compaction: z
    // No `strategy`: there is one compaction (summary + tail; plugins hook into it), and a setting nobody reads must not exist.
    .object({
      instructions: z.string().describe('What summaries of this agent\'s conversations must keep, besides compaction.instructions.').optional(),
      triggerPct: z.number().min(0.1).max(0.95).describe('Compact at this share of the model\'s window (0.1 to 0.95) instead of compaction.trigger_percent.').optional(),
    })
    .optional(),
  subAgents: z
    .object({
      allowed: z.boolean().describe('Whether it may start sub-agents.').default(false),
      maxDepth: z.number().int().min(1).describe('How deep sub-agents may start further ones; 1 = they may not.').default(1),
      maxConcurrent: z.number().int().min(1).describe('Sub-agents of one conversation working at the same time.').default(3),
      specs: z.array(z.string()).describe('Agents it may start as sub-agents. Unset: any.').optional(),
    })
    .default({ allowed: false, maxDepth: 1, maxConcurrent: 3 }),
  escalateTo: z.string().describe('Agent it may switch the conversation to from the next turn. A person is asked first when that agent may do high-risk things; outside content never causes it.').optional(),
});
export type AgentSpec = z.infer<typeof AgentSpec>;
export type AgentSpecInput = z.input<typeof AgentSpec>;

type RawSpec = Record<string, unknown> & { id: string; extends?: string };

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Child wins; maps merge key by key; arrays and scalars replace whole. */
export function deepMerge(base: Record<string, unknown>, over: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) {
    const b = out[k];
    out[k] = isPlainObject(b) && isPlainObject(v) ? deepMerge(b, v) : v;
  }
  return out;
}

export interface CatalogIssue { id: string; message: string }

const camel = (key: string) => key.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());

/** Config is snake_case; specs are camelCase inside. Both spellings are accepted for every key. */
export function camelizeKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(camelizeKeys);
  if (isPlainObject(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [camel(k), camelizeKeys(v)]));
  return value;
}

type ZodLike = { def?: { type?: string; innerType?: ZodLike; shape?: Record<string, ZodLike> }; shape?: Record<string, ZodLike> };

/** The object shape under defaults/optionals, if any. */
function objectShape(schema: ZodLike): Record<string, ZodLike> | undefined {
  let s: ZodLike | undefined = schema;
  for (let i = 0; s && i < 5; i++) {
    if (s.def?.type === 'object') return s.shape ?? s.def.shape;
    s = s.def?.innerType;
  }
  return undefined;
}

/** Keys the spec does not know (a typo would otherwise be dropped silently and loosen the agent). */
function unknownKeys(value: unknown, shape: Record<string, ZodLike> | undefined, path: string[] = []): string[] {
  if (!shape || !isPlainObject(value)) return [];
  const out: string[] = [];
  for (const [k, v] of Object.entries(value)) {
    const child = shape[k];
    if (!child) out.push([...path, k].join('.'));
    // Tool selectors check their own keys (strict).
    else if (k !== 'tools' && k !== 'untrustedTools') out.push(...unknownKeys(v, objectShape(child), [...path, k]));
  }
  return out;
}

/**
 * Resolves `extends` chains and validates each entry. Never throws: a bad entry is
 * reported and left out, the rest of the catalog still loads.
 */
export function resolveCatalog(input: readonly RawSpec[]): { specs: Map<string, AgentSpec>; issues: CatalogIssue[] } {
  const raw = input.map((r) => camelizeKeys(r) as RawSpec);
  const byId = new Map(raw.map((r) => [r.id, r]));
  const specs = new Map<string, AgentSpec>();
  const issues: CatalogIssue[] = [];

  const flatten = (id: string, seen: string[]): Record<string, unknown> | undefined => {
    const entry = byId.get(id);
    if (!entry) {
      issues.push({ id: seen[0] ?? id, message: `extends unknown agent '${id}'` });
      return undefined;
    }
    if (seen.includes(id)) {
      issues.push({ id: seen[0] ?? id, message: `extends cycle: ${[...seen, id].join(' → ')}` });
      return undefined;
    }
    if (!entry.extends) return entry;
    const parent = flatten(entry.extends, [...seen, id]);
    return parent ? deepMerge(parent, entry) : undefined;
  };

  for (const entry of raw) {
    const flat = flatten(entry.id, []);
    if (!flat) continue;
    const unknown = unknownKeys(flat, objectShape(AgentSpec as unknown as ZodLike));
    if (unknown.length) {
      const snake = unknown.map((k) => k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`));
      issues.push({ id: entry.id, message: `unknown setting${unknown.length > 1 ? 's' : ''}: ${snake.join(', ')} (the agent is not loaded until fixed)` });
      continue;
    }
    const parsed = AgentSpec.safeParse({ ...flat, id: entry.id, extends: entry.extends });
    if (parsed.success) specs.set(entry.id, parsed.data);
    else issues.push({ id: entry.id, message: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') });
  }
  return { specs, issues };
}
