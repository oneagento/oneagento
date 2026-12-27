import type { Message } from '@oneagento/contracts';
import type { RegisteredTool, ToolRegistry } from './tools.ts';

/** `tools.deferred` (spec 06 §4.5): only a core set of tools is sent; the rest are loaded on demand. */
export interface DeferredSettings {
  enabled: boolean;
  coreGroups: string[];
  alwaysLoad: string[];
  maxCatalogChars: number;
}

export const LOAD_TOOLS = 'load_tools';

const badge = (t: RegisteredTool) => `[${t.meta.modes.join('')}/${t.meta.criticality === 'high' ? 'hi' : t.meta.criticality === 'mid' ? 'mid' : 'lo'}${t.meta.permission === 'approval_required' ? '!' : ''}]`;
const firstSentence = (text: string, max: number) => {
  const s = (/^[^.!?\n]*[.!?]?/.exec(text.trim())?.[0] ?? '').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};

/**
 * Tools shown from the first call (TFW-061): `load_tools`, tools marked core, and tools of the
 * core groups or named in `always_load` — never tools of MCP servers or workers, which can be
 * many and are loaded when needed. `own` are the tools an agent always has (its `tools.always`),
 * whoever provides them.
 */
export function coreSet(registry: ToolRegistry, settings: DeferredSettings, own: readonly string[] = []): Set<string> {
  const core = new Set<string>([LOAD_TOOLS]);
  for (const t of registry.list()) {
    if (own.includes(t.name)) core.add(t.name);
    if (t.source.startsWith('mcp:') || t.source.startsWith('worker:')) continue;
    if (t.meta.core || settings.coreGroups.includes(t.meta.group) || settings.alwaysLoad.includes(t.name)) core.add(t.name);
  }
  return core;
}

/**
 * Between turns, tools loaded earlier are dropped again unless the history about to be sent
 * still mentions them (TFW-068): some providers reject a history that calls a tool missing
 * from the tool list. Returns what was dropped.
 */
export function collectExposure(exposure: Set<string>, core: ReadonlySet<string>, history: readonly Message[]): string[] {
  const mentioned = new Set<string>();
  for (const m of history) for (const p of m.parts) if (p.type === 'tool_call' || p.type === 'tool_result') mentioned.add(p.name);
  const dropped: string[] = [];
  for (const name of exposure) {
    if (core.has(name) || mentioned.has(name)) continue;
    exposure.delete(name);
    dropped.push(name);
  }
  return dropped;
}

/** The prompt block listing what can be loaded (TFW-069). Empty when nothing is deferred. */
export function catalogBlock(deferred: readonly RegisteredTool[], maxChars: number): string {
  if (deferred.length === 0) return '';
  const groups = new Map<string, RegisteredTool[]>();
  for (const t of [...deferred].sort((a, b) => a.name.localeCompare(b.name))) groups.set(t.meta.group, [...(groups.get(t.meta.group) ?? []), t]);
  const names = [...groups.keys()].sort();
  const header = [
    'More tools are available but not loaded yet, to keep this prompt small.',
    'Load what you need with load_tools — by name, by group, or by searching — and use it in the same turn.',
    'Calling a listed tool directly also loads it.',
    'Badges: [modes/risk] — r read, w write, x execute, net network; lo/mid/hi risk; ! asks the user first.',
    '',
    'Available to load:',
  ];
  const section = (g: string) => [`  ${g}:`, ...(groups.get(g) ?? []).map((t) => `    - ${t.name.padEnd(24)} ${badge(t).padEnd(8)} ${firstSentence(t.description, 88)}`)];
  let shown = names;
  let lines = [...header, ...shown.flatMap(section)];
  const budget = maxChars - 300;
  while (shown.length > 1 && lines.join('\n').length > budget) {
    shown = shown.slice(0, -1);
    lines = [...header, ...shown.flatMap(section)];
  }
  const firstGroup = names[0] as string;
  const first = (groups.get(firstGroup) ?? [])[0] as RegisteredTool;
  const lastTool = (groups.get(names.at(-1) as string) ?? [])[0] as RegisteredTool;
  const word = lastTool.name.split('_').sort((a, b) => b.length - a.length)[0] ?? lastTool.name;
  const footer = [
    ...(shown.length < names.length ? [`…and ${names.length - shown.length} more group(s) not shown — search with load_tools(query=...).`] : []),
    'Examples:',
    `  load_tools(names=["${first.name}"])`,
    `  load_tools(groups=["${firstGroup}"], mode="r", max_criticality="low")`,
    `  load_tools(query="${word}")`,
  ];
  return [...lines, '', ...footer].join('\n');
}

export interface LoadRequest {
  query?: string | null;
  names?: string[] | null;
  groups?: string[] | null;
  mode?: 'r' | 'w' | 'x' | null;
  max_criticality?: 'low' | 'mid' | 'high' | null;
  limit?: number | null;
}

export interface LoadOutcome {
  loaded: RegisteredTool[];
  already: string[];
  notPermitted: string[];
  unknown: string[];
}

const RANK = { low: 0, mid: 1, high: 2 } as const;

/**
 * Adds tools to a session's exposure (TFW-065). Only tools the session may use (`permitted`)
 * are loaded; the rest are reported by name.
 */
export function exposeTools(registry: ToolRegistry, permitted: ReadonlyMap<string, RegisteredTool>, exposure: Set<string>, req: LoadRequest): LoadOutcome {
  const out: LoadOutcome = { loaded: [], already: [], notPermitted: [], unknown: [] };
  if (req.names?.length) {
    for (const name of req.names) {
      const tool = permitted.get(name);
      if (exposure.has(name) || tool?.meta.core) out.already.push(name);
      else if (tool) {
        exposure.add(name);
        out.loaded.push(tool);
      } else if (registry.get(name)) out.notPermitted.push(name);
      else out.unknown.push(name);
    }
    return out;
  }
  const limit = Math.max(1, req.limit ?? 12);
  const q = req.query?.trim().toLowerCase() ?? '';
  for (const tool of [...permitted.values()].sort((a, b) => a.name.localeCompare(b.name))) {
    if (out.loaded.length >= limit) break;
    if (exposure.has(tool.name) || tool.meta.core) continue;
    if (req.groups?.length && !req.groups.includes(tool.meta.group)) continue;
    if (req.mode && !tool.meta.modes.includes(req.mode)) continue;
    if (req.max_criticality && RANK[tool.meta.criticality] > RANK[req.max_criticality]) continue;
    if (q && ![tool.name, tool.description, tool.meta.group].some((s) => s.toLowerCase().includes(q))) continue;
    exposure.add(tool.name);
    out.loaded.push(tool);
  }
  return out;
}

/** The reply `load_tools` gives the model (TFW-066). */
export function describeLoad(o: LoadOutcome): string {
  const lines: string[] = [];
  if (o.loaded.length) lines.push(`Loaded ${o.loaded.length} tool(s) — callable right now, in this turn:`, ...o.loaded.map((t) => `  - ${t.name} ${badge(t)}`));
  if (o.already.length) lines.push(`Already loaded: ${o.already.join(', ')}`);
  if (o.notPermitted.length) lines.push(`Not loaded — you don't hold these in this session: ${o.notPermitted.join(', ')}`);
  if (o.unknown.length) lines.push(`No such tool: ${o.unknown.join(', ')}`);
  if (!lines.length) lines.push('Nothing to load. No tool matched; try a shorter query or a group name from the list in your instructions.');
  return lines.join('\n');
}
