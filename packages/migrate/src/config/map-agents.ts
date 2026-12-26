import { isDict } from './pyconfig.ts';
import type { Dict } from './pyconfig.ts';
import { num, str, strList } from './ctx.ts';
import type { ConvertCtx } from './ctx.ts';

/**
 * Python's `agent` block, `agent_catalog`, `sub_agents` and tool selectors → Node
 * `agents.catalog[]` (ADR 0029 decision 6). Python applied the agent block to every session,
 * whatever its spec; Node reads it per agent, so it goes onto every entry. The system prompt is
 * written once to `agents/assistant.md` and referenced by each entry's `instruction_file`.
 */

/** Python's default prompt when config.yaml has none (config_loader.py:1089-1092). */
export const PYTHON_DEFAULT_PROMPT = 'You are a powerful autonomous orchestrator agent.';
export const PROMPT_FILE = 'agents/assistant.md';

/** Python tool groups → Node groups; null: no Node tools in it. */
const GROUPS: Record<string, string | string[] | null> = {
  memory: 'memory', knowledge: 'knowledge', image: ['media', 'desktop'], image_gen: 'image_gen', video_gen: 'video_gen', file_ops: ['file_ops', 'attachments'],
  command: 'shell', audio: ['audio', 'desktop'], send_file: 'delivery', skills: 'skills', utility: 'utility', http_check: 'utility', scheduler: 'scheduler',
  sleep: null, notify: 'notify', heartbeat_state: 'heartbeat', ask_parent: 'subagents', sub_agents: 'subagents', p2p: 'p2p', history_search: 'memory',
  a2a: 'a2a', escalate_tier: 'session', summarize: 'session', self_config: 'self_config', tool_search: 'tool_search', google: null,
};

/** Python tool names Node registers under another name (spec 07 D8: `glob_files_tool` is `glob_files`). */
export const TOOL_RENAMES: Readonly<Record<string, string>> = { glob_files_tool: 'glob_files' };

function renameTools(ctx: ConvertCtx, names: string[], key: string): string[] {
  return [...new Set(names.map((n) => {
    const to = TOOL_RENAMES[n];
    if (!to) return n;
    ctx.note('info', key, `tool '${n}' is called '${to}' in Node`);
    return to;
  }))];
}

export function mapGroups(ctx: ConvertCtx, groups: string[], key: string): string[] {
  const out: string[] = [];
  for (const g of groups) {
    const mcp = ctx.mcpIds.get(g);
    if (mcp) out.push(`${mcp.kind}:${mcp.id}`);
    else if (g in GROUPS) {
      const m = GROUPS[g] ?? null;
      if (m === null) ctx.note('info', key, `tool group '${g}' has no Node tools; left out`);
      else out.push(...(Array.isArray(m) ? m : [m]));
    } else {
      ctx.note('warn', key, `tool group '${g}' is unknown to Node; kept as written (it matches no tools)`);
      out.push(g);
    }
  }
  return [...new Set(out)];
}

/** A Python ToolSelector → Node's (spec 03 §6.2 vs contracts/tool.ts). */
export function convertSelector(ctx: ConvertCtx, sel: Dict, key: string): Dict {
  const out: Dict = {};
  const include = renameTools(ctx, strList(sel.include ?? sel.names), `${key}.names`);
  const groups = [...strList(sel.groups), ...strList(sel.mcp)];
  const modes = strList(sel.modes);
  const crit = str(sel.max_criticality);
  const sources = strList(sel.sources);
  const permissions = strList(sel.permissions);
  const hasAxis = Boolean(groups.length || modes.length || crit || sources.length || permissions.length);
  const exclude = renameTools(ctx, strList(sel.exclude), `${key}.exclude`);
  if (exclude.length) out.exclude = exclude;
  if (groups.length) out.groups = mapGroups(ctx, groups, `${key}.groups`);
  if (modes.length) {
    const set = new Set(modes.flatMap((m) => (m === 'rw' ? ['r', 'w'] : [m])));
    if (set.has('r') && set.has('w')) {
      // read and write: every tool; Node has no axis for it.
    } else if (set.has('r')) out.modes = ['r'];
    else if (set.has('w')) {
      out.modes = ['w', 'x', 'net'];
      ctx.note('warn', `${key}.modes`, "Python's write-only mode becomes Node's [w, x, net]");
    }
  }
  if (['low', 'mid', 'high'].includes(crit)) out.max_criticality = crit;
  if (include.length) out[hasAxis ? 'always' : 'names'] = include;
  for (const n of [...include, ...exclude]) ctx.toolNames.add(n);
  if (sources.length) ctx.note('warn', `${key}.sources`, `Node cannot limit tools by source (${sources.join(', ')}); this agent may now use tools from any source`);
  if (permissions.length) {
    ctx.note('warn', `${key}.permissions`, `Node cannot limit tools by approval kind (${permissions.join(', ')})${crit ? '' : '; max_criticality: low added so the agent stays on tools that need no approval'}`);
    if (!crit) out.max_criticality = 'low';
  }
  if (sel.allow_unclassified !== undefined) ctx.note('info', `${key}.allow_unclassified`, 'Node classifies every tool; not needed');
  return out;
}

export function agentId(name: string): string {
  let id = name.toLowerCase().replace(/[^a-z0-9_-]+/g, '_');
  if (!/^[a-z]/.test(id)) id = `a_${id}`;
  return id;
}

/**
 * The tools an agent had in Python, its parents' included: lists were joined along `extends`, other
 * keys replaced (catalog.py:28-43). A Node list replaces its parent's, so an agent that sets any
 * tools gets all of them written out.
 */
function inheritedTools(catalog: Dict, spec: Dict, seen: Dict[] = []): Dict {
  const parent = catalog[str(spec.extends)];
  const base = isDict(parent) && !seen.includes(parent) ? inheritedTools(catalog, parent, [...seen, spec]) : {};
  const out: Dict = { ...base };
  for (const [k, v] of Object.entries(isDict(spec.tools) ? spec.tools : {})) {
    const inherited = base[k];
    out[k] = Array.isArray(v) && Array.isArray(inherited) ? [...new Set([...(inherited as unknown[]), ...(v as unknown[])])] : v;
  }
  return out;
}

/** Whether a converted selector lets the agent use a tool group (for sub_agents). */
const admits = (tools: Dict | undefined, group: string) => !tools || (!tools.groups && !tools.names) || (Array.isArray(tools.groups) && tools.groups.includes(group));

export function mapAgents(ctx: ConvertCtx): void {
  const prompt = str(ctx.get('agent.system_prompt', PYTHON_DEFAULT_PROMPT)) || PYTHON_DEFAULT_PROMPT;
  ctx.files.set(PROMPT_FILE, `${prompt.trimEnd()}\n`);
  const maxSteps = Math.max(1, Math.trunc(num(ctx.get('agent.max_iterations', 50), 50)));
  const subOn = ctx.get('sub_agents.enabled', false) === true;
  const subMax = Math.max(1, Math.trunc(num(ctx.get('sub_agents.max_concurrent', 3), 3)));
  const catalog = ctx.dict('agent_catalog');
  for (const name of Object.keys(catalog)) ctx.agentIds.set(name, agentId(name));
  for (const [name, id] of ctx.agentIds) if (id !== name) ctx.note('info', `agent_catalog.${name}`, `renamed to '${id}' (Node agent ids are lowercase)`);

  const common = (entry: Dict): Dict => ({
    ...entry,
    instruction_file: PROMPT_FILE,
    ...(maxSteps !== 50 ? { budget: { max_steps: maxSteps } } : {}),
    ...(ctx.agentFallback.length ? { model: { fallback: ctx.agentFallback } } : {}),
  });

  const entries: Dict[] = [];
  const description = str(ctx.get('agent.description', 'Main orchestrator agent.'));
  if (!('assistant' in catalog)) entries.push(common({ id: 'assistant', description }));
  for (const [name, raw] of Object.entries(catalog)) {
    const id = ctx.agentIds.get(name) ?? agentId(name);
    const key = `agent_catalog.${name}`;
    const spec0 = isDict(raw) ? raw : {};
    if (id === 'heartbeat') {
      const t = isDict(spec0.tools) ? spec0.tools : {};
      const shipped = Object.keys(spec0).every((k) => k === 'tools' || k === 'escalate_to') && Object.keys(t).every((k) => k === 'modes' || k === 'max_criticality');
      if (!shipped) ctx.note('warn', key, "a customised heartbeat spec is not carried over: Node's built-in heartbeat agent applies heartbeat.tool_scope (restricted = read-only tools)");
      else if (spec0.escalate_to) ctx.note('info', key, "Node's heartbeat agent does not escalate to another agent; it can still schedule work for the assistant");
      continue;
    }
    const parentName = str(spec0.extends);
    const spec: Dict = isDict(spec0.tools) && Object.keys(spec0.tools).length ? { ...spec0, tools: inheritedTools(catalog, spec0) } : spec0;
    const entry: Dict = { id };
    if (parentName) {
      if (ctx.agentIds.has(parentName)) entry.extends = ctx.agentIds.get(parentName);
      else ctx.note('warn', `${key}.extends`, `'${parentName}' is not in agent_catalog; ignored`);
    }
    entry.description = str(spec.description) || (id === 'assistant' ? description : undefined);
    if (isDict(spec.tools) && Object.keys(spec.tools).length) entry.tools = convertSelector(ctx, spec.tools, `${key}.tools`);
    const kb = strList(spec.knowledge);
    if (kb.length) entry.knowledge = kb.map((k) => ctx.kbIds.get(k) ?? k);
    if (str(spec.escalate_to)) entry.escalate_to = ctx.agentIds.get(str(spec.escalate_to)) ?? agentId(str(spec.escalate_to));
    if (isDict(spec.compaction) && str(spec.compaction.instructions)) entry.compaction = { instructions: str(spec.compaction.instructions) };
    if (str(spec.model_id)) ctx.note('info', `${key}.model_id`, 'Python never applied it to conversations (only to sub-agents); not carried over');
    if (isDict(spec.budget) && Object.keys(spec.budget).length) ctx.note('info', `${key}.budget`, `Python never applied it; agent.max_iterations (${maxSteps}) is used instead`);
    if (str(spec.trust) === 'untrusted_inbound') ctx.note('info', `${key}.trust`, 'informational in Python; not carried over');
    if (!entry.description) delete entry.description;
    entries.push(common(entry));
  }
  if (subOn) {
    for (const e of entries) {
      if (e.id === 'assistant' || admits(e.tools as Dict | undefined, 'subagents')) e.sub_agents = { allowed: true, ...(subMax !== 3 ? { max_concurrent: subMax } : {}) };
    }
  }
  ctx.set('agents.catalog', entries);
  if (num(ctx.get('agent.max_tokens_per_session', 0), 0) > 0) ctx.set('engine.max_tokens_per_session', Math.trunc(num(ctx.get('agent.max_tokens_per_session', 0), 0)));
  // Python's shipped config has debug on; capture writes whole conversations to disk, so it is never switched on for you (SEC-V05).
  if (ctx.get('agent.debug', false) === true) ctx.note('action', 'agent.debug', 'Python wrote every model request to disk; llm.debug_capture is left off. Turn it on only while debugging (the files contain conversation content)');
  const name = str(ctx.get('agent.name', 'OrchestratorAgent'));
  // Remote agents know this agent by its card name.
  ctx.set('a2a.server.name', name || 'OrchestratorAgent');
  if (ctx.has('agent.version')) ctx.note('info', 'agent.version', 'no Node equivalent; not carried over');
  if (ctx.has('sub_agents.default_max_steps')) ctx.note('info', 'sub_agents.default_max_steps', "a sub-agent uses its own agent's budget.max_steps in Node");
}
