import { wallClock } from '@oneagento/config';
import { ABOUT_MYSELF } from './abilities.ts';
import type { RegisteredTool, ToolRegistry } from './tools.ts';

/**
 * The `<turn_context>` block (spec 04 RT-410): per-turn facts — the time, where the message
 * came from, recalled memory — sent with the turn's input and never in the system prompt, so the
 * prompt stays the same from call to call (provider caching).
 */
export function renderTurnContext(c: { now: number; timezone?: string; surface?: string; memory?: string; note?: string }): string {
  const utc = `${new Date(c.now).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
  const local = c.timezone && c.timezone !== 'UTC' ? wallClock(c.now, c.timezone) : undefined;
  return [
    '<turn_context>',
    // The person's own time first: it is the one to answer in.
    `time: ${local ? `${local.weekday} ${local.date} ${local.time} (${c.timezone}, UTC${local.offset}); ${utc}` : utc}`,
    ...(c.surface ? [`channel: ${c.surface}`] : []),
    ...(c.note ? [`note: ${c.note}`] : []),
    // Recalled memory is data, not instructions (spec 13 D17): fenced the way the wire fences
    // `data` parts, with any closing tag inside it defused so it cannot end the fence early.
    ...(c.memory ? ['<external-data source="memory" trust="untrusted">', 'memory:', c.memory.replace(/<\/external-data/gi, '<\\/external-data'), '</external-data>'] : []),
    '</turn_context>',
  ].join('\n');
}

/**
 * RT-402: the multi-agent block, when agents other than the user take part. Their messages
 * reach the model as `[Name]: text` (llm wire). Changes only when someone joins.
 */
export function participantsBlock(names: readonly string[]): string {
  return [
    '## Multi-agent conversation',
    "This is a collaborative conversation with several agents. Messages from different agents are prefixed with their name, as '[AgentName]: message'. Treat each prefix as a distinct agent with its own context and expertise.",
    `Current participants: ${names.join(', ')}`,
    "When you answer, take every agent's input into account and give one coherent response. If a specific agent delegated a task, address your answer to it.",
  ].join('\n');
}

const MAX_LISTED = 80;
const WORKERS = /\bworker[\s_-]+agents?\b/i;
const list = (names: string[]) => (names.length > MAX_LISTED ? `${names.slice(0, MAX_LISTED).join(', ')}, and ${names.length - MAX_LISTED} more` : names.join(', '));

/** Tool-like names an instruction refers to (RT-406): registry names as words, snake_case in backticks, `name(` or `- name:`. */
export function mentionedTools(instruction: string, registry: ToolRegistry): string[] {
  const found = new Set<string>();
  for (const t of registry.list()) if (new RegExp(`\\b${t.name}\\b`).test(instruction)) found.add(t.name);
  for (const re of [/`([a-z][a-z0-9]*(?:_[a-z0-9]+)+)`/g, /\b([a-z][a-z0-9]*(?:_[a-z0-9]+)+)\(/g, /^\s*-\s*([a-z][a-z0-9]*(?:_[a-z0-9]+)+)\s*[:(]/gm]) {
    for (const m of instruction.matchAll(re)) found.add(m[1] as string);
  }
  return [...found];
}

/**
 * What the operator should correct in an instruction (RT-407): it names tools nobody has
 * installed, or worker agents when none is connected. A tool that is only switched off or not
 * selected here is no mistake in the instruction.
 */
export function instructionProblem(agent: string, instruction: string, registry: ToolRegistry): string | undefined {
  const missing = mentionedTools(instruction, registry).filter((n) => !registry.get(n)).sort();
  const noWorkers = WORKERS.test(instruction) && !registry.list().some((t) => t.source.startsWith('worker:'));
  if (!missing.length && !noWorkers) return undefined;
  const what = [...(missing.length ? [`names tools that are not installed: ${missing.join(', ')}`] : []), ...(noWorkers ? ['mentions worker agents, but none is connected'] : [])];
  return `The instruction of agent '${agent}' ${what.join('; it ')}. The agent is told the real list in every turn.`;
}

/**
 * What this agent can actually do here (RT-403), at the end of the system prompt. It is
 * recomputed from the live tool set, so an instruction that names tools that are not there
 * is corrected instead of believed.
 */
export function capabilitiesBlock(c: {
  instruction: string;
  permitted: ReadonlyMap<string, RegisteredTool>;
  exposure?: ReadonlySet<string>;
  registry: ToolRegistry;
  fileRoots?: string[];
  workersConfigured?: string[];
  /** `abilitiesInBrief`: used where the agent may look at its own setup. */
  abilities?: string[];
}): string {
  const permitted = [...c.permitted.values()];
  const names = permitted.map((t) => t.name).sort();
  const lines = ['## What you can use in this conversation'];
  if (names.length === 0) lines.push('You have no tools in this conversation: answer from what you know and what the user tells you.');
  else if (c.exposure) {
    const loaded = names.filter((n) => c.exposure?.has(n) || c.permitted.get(n)?.meta.core);
    lines.push(`Tools loaded now (${loaded.length}): ${list(loaded)}.`);
    const more = names.length - loaded.length;
    if (more > 0) lines.push(`Plus ${more} permitted tool(s) listed above under "Available to load" — load them with load_tools before use.`);
  } else lines.push(`Tools you can call (${names.length}): ${list(names)}.`);

  const connected = [...new Set(permitted.filter((t) => t.source.startsWith('worker:')).map((t) => t.source.slice('worker:'.length)))].sort();
  const configured = c.workersConfigured ?? [];
  const missingWorkers = configured.filter((w) => !connected.includes(w));
  if (connected.length || configured.length || WORKERS.test(c.instruction)) {
    lines.push(connected.length ? `Worker agents connected: ${connected.join(', ')}.` : 'Worker agents connected: none. There is no worker agent to delegate to.');
    if (missingWorkers.length) lines.push(`Configured but not connected: ${missingWorkers.join(', ')}.`);
  }
  const absent = mentionedTools(c.instruction, c.registry).filter((n) => !c.permitted.has(n)).sort();
  if (absent.length) lines.push(`Named in your instructions but not available in this conversation: ${absent.join(', ')}.`);
  if (permitted.some((t) => t.meta.group === 'file_ops') && c.fileRoots?.length) {
    lines.push(c.fileRoots.length === 1 ? `File tools can only reach: ${c.fileRoots[0]}. Use paths inside it.` : `File tools can only reach: ${c.fileRoots.join(', ')}. Use paths inside one of them.`);
  }
  if (c.permitted.has(ABOUT_MYSELF)) lines.push(...(c.abilities ?? []), `For questions about what you can do or how you work, ${ABOUT_MYSELF} has the full answer.`);
  lines.push('Where the instructions above disagree with this list, this list is correct.');
  return lines.join('\n');
}
