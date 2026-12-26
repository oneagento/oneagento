import { z } from 'zod';
import { ContentPart, PendingKind } from './message.ts';

export const ToolMode = z.enum(['r', 'w', 'x', 'net']);
export const Criticality = z.enum(['low', 'mid', 'high']);
export type Criticality = z.infer<typeof Criticality>;
export const CRITICALITY_ORDER: Record<Criticality, number> = { low: 0, mid: 1, high: 2 };

export const SessionKind = z.enum(['chat', 'heartbeat', 'trigger', 'subagent', 'peer', 'incident']);
export type SessionKind = z.infer<typeof SessionKind>;

export const ToolMeta = z.object({
  group: z.string().min(1),
  modes: z.array(ToolMode).min(1),
  criticality: Criticality,
  permission: z.enum(['auto', 'approval_required', 'never']),
  /** Always exposed to the model, never deferred. */
  core: z.boolean().default(false),
  sessionKinds: z.array(SessionKind).optional(),
  /** Safe to run again after an at-least-once resume. */
  idempotent: z.boolean().default(false),
});
export type ToolMeta = z.infer<typeof ToolMeta>;

/** Which tools an agent, role or session may use. Empty selector = everything. */
// Strict: a misspelled key would otherwise be dropped silently and leave an agent less restricted than its author meant.
// Names are bounded: selectors arrive in request bodies too.
const SelectorName = z.string().max(200);
export const ToolSelector = z.strictObject({
  groups: z.array(SelectorName).describe('Tool groups allowed, e.g. file_ops, memory, mcp:<id>. With neither groups nor names, every tool passes this test.').optional(),
  names: z.array(SelectorName).describe('Tools allowed by name, besides groups.').optional(),
  exclude: z.array(SelectorName).describe('Tools never allowed; wins over everything else.').optional(),
  modes: z.array(ToolMode).describe('Only tools that do nothing beyond these: r (read), w (write), x (run programs), net (reach the network).').optional(),
  maxCriticality: Criticality.describe('Only tools up to this risk: low, mid or high.').optional(),
  always: z.array(SelectorName).describe('Allowed whatever modes, max_criticality, groups and names say (exclude still wins): a restricted agent\'s own tools.').optional(),
});
export type ToolSelector = z.infer<typeof ToolSelector>;

export const LedgerEntry = z.object({
  kind: z.enum(['file_written', 'file_deleted', 'command_run', 'network_call', 'other']),
  detail: z.string(),
  ok: z.boolean().default(true),
  exitCode: z.number().int().optional(),
});
export type LedgerEntry = z.infer<typeof LedgerEntry>;

export const ToolResult = z
  .object({
    status: z.enum(['ok', 'error', 'pending']),
    content: z.array(ContentPart),
    artifacts: z.array(z.object({ mediaId: z.string(), mime: z.string(), kind: z.enum(['image', 'audio', 'video', 'file']) })).optional(),
    pending: z
      .object({
        kind: PendingKind,
        ref: z.string().min(1),
        /** true = the turn ends and resumes when the result arrives. */
        suspend: z.boolean(),
        expiresAt: z.number().int().optional(),
      })
      .optional(),
    ledger: z.array(LedgerEntry).optional(),
  })
  .refine((r) => (r.status === 'pending') === (r.pending !== undefined), {
    message: "'pending' details are required exactly when status is 'pending'",
  });
export type ToolResult = z.infer<typeof ToolResult>;

/**
 * Old (Python) tool names a selector may still use, and the tool each now means (spec 07 D8).
 * The migrator rewrites them; a hand-written selector keeps working, with a config warning.
 */
export const TOOL_ALIASES: Readonly<Record<string, string>> = { glob_files_tool: 'glob_files' };

/** Whether a selector list names the tool, by its name or an old alias of it. */
const names = (list: readonly string[] | undefined, name: string): boolean => Boolean(list?.some((n) => n === name || TOOL_ALIASES[n] === name));

export function selectorAllows(selector: ToolSelector, name: string, meta: ToolMeta): boolean {
  if (names(selector.exclude, name)) return false;
  if (names(selector.always, name)) return true;
  if (selector.maxCriticality && CRITICALITY_ORDER[meta.criticality] > CRITICALITY_ORDER[selector.maxCriticality]) return false;
  if (selector.modes && !meta.modes.every((m) => selector.modes?.includes(m))) return false;
  const hasInclude = selector.groups !== undefined || selector.names !== undefined;
  if (!hasInclude) return true;
  return Boolean(names(selector.names, name) || selector.groups?.includes(meta.group));
}

/** Does the selector speak of this tool itself (its name or group), not only of modes or risk? */
export function namesTool(selector: ToolSelector | undefined, name: string, group: string): boolean {
  if (!selector) return false;
  return Boolean(selector.groups?.includes(group)) || names(selector.names, name) || names(selector.always, name);
}

/** Intersection: a tool passes only if every selector allows it. */
export function andSelectors(...selectors: ToolSelector[]): (name: string, meta: ToolMeta) => boolean {
  return (name, meta) => selectors.every((s) => selectorAllows(s, name, meta));
}
