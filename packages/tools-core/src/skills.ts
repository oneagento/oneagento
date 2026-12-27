import { watch } from 'node:fs';
import type { FSWatcher } from 'node:fs';
import { readFile, readdir, stat } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import type { AgentSpec, Message, ToolSelector } from '@oneagento/contracts';
import { defineTool, failure } from '@oneagento/engine';
import type { ToolDefinition, TurnStage } from '@oneagento/engine';
import { describeError } from '@oneagento/kernel';
import type { Logger } from '@oneagento/kernel';

export interface Skill {
  name: string;
  description: string;
  dir: string;
  body: string;
  /** Supporting documents: `<folder>/<stem>` → file (read when asked, so edits show at once). */
  docs: Map<string, string>;
  /** Agent Skills `allowed-tools`: while the skill is active the agent has only these. */
  allowedTools?: string[];
  /** Agents this skill is for; absent = all. */
  agents?: string[];
}

const DOC_TYPES = new Set(['.md', '.txt', '.sh', '.py', '.yaml', '.yml', '.json']);
const FRONTMATTER = /^---\s*\n([\s\S]*?)\n---\s*\n?([\s\S]*)$/;

const listOf = (v: unknown): string[] | undefined => (Array.isArray(v) ? v.map(String) : typeof v === 'string' && v.trim() ? v.split(/[,\s]+/).filter(Boolean) : undefined);

/**
 * `SKILL.md` (spec 06 TFW-151, Agent Skills format): YAML frontmatter (`name`, `description`,
 * `allowed-tools`, `agents`, `enabled`), then the instructions. Frontmatter that is not valid
 * YAML is read line by line as `key: value` (Python's parser).
 */
export function parseSkill(text: string, folder: string): { meta: Record<string, unknown>; body: string } {
  const m = FRONTMATTER.exec(text);
  if (!m) return { meta: { name: folder, description: '' }, body: text.trim() };
  let meta: Record<string, unknown> = {};
  try {
    const parsed: unknown = parseYaml(m[1] as string);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) meta = parsed as Record<string, unknown>;
  } catch {
    for (const line of (m[1] as string).split('\n')) {
      const kv = /^([\w][\w-]*):\s*(.*)$/.exec(line.trim());
      if (!kv) continue;
      const raw = (kv[2] as string).trim().replace(/^["']|["']$/g, '');
      meta[kv[1] as string] = /^(true|false)$/i.test(raw) ? raw.toLowerCase() === 'true' : raw;
    }
  }
  return { meta, body: (m[2] as string).trim() };
}

/**
 * What the Agent Skills spec asks of the frontmatter: a lowercase hyphenated `name` of
 * at most 64 characters, matching its folder, and a `description` of 1–1024 characters. A skill
 * that breaks a rule still loads (Python accepted it); the problems are logged.
 */
export function skillProblems(meta: Record<string, unknown>, folder: string): string[] {
  const out: string[] = [];
  const name = typeof meta.name === 'string' ? meta.name.trim() : '';
  const description = typeof meta.description === 'string' ? meta.description.trim() : '';
  if (!name) out.push('name is missing');
  else {
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name)) out.push(`name '${name}' should be lowercase letters, digits and single hyphens`);
    if (name.length > 64) out.push('name is longer than 64 characters');
    if (name !== folder) out.push(`name '${name}' differs from its folder '${folder}'`);
  }
  if (!description) out.push('description is missing');
  else if (description.length > 1024) out.push('description is longer than 1024 characters');
  if (meta['allowed-tools'] !== undefined && !listOf(meta['allowed-tools'])) out.push('allowed-tools should be a list of tool names');
  return out;
}

/** Claude Code tool names that skills written for it list in `allowed-tools`, and ours. */
const CLAUDE_TOOL_NAMES: Record<string, string[]> = {
  bash: ['run_command'], read: ['read_file'], write: ['write_file'], edit: ['edit_file'], multiedit: ['edit_file'],
  glob: ['glob_files'], grep: ['search_files'], ls: ['list_directory'], webfetch: ['http_check'],
};

/** A skill's `allowed-tools` as a selector: our names as given, Claude Code names mapped, `Bash(git:*)` read as `Bash`. `load_skill` always stays. */
export function allowedToolsSelector(allowed: readonly string[]): ToolSelector {
  const names = new Set<string>(['load_skill']);
  for (const raw of allowed) {
    const name = raw.replace(/\(.*\)$/, '').trim();
    if (!name) continue;
    for (const n of CLAUDE_TOOL_NAMES[name.toLowerCase()] ?? [name]) names.add(n);
  }
  return { names: [...names] };
}

/**
 * The skill in use now: the last one loaded since the user's latest message, with
 * load_skill or `s/<name>` in that message. It stays active for the rest of that request.
 */
export function activeSkill(messages: readonly Message[], skills: readonly Skill[], promptTrigger: boolean): Skill | undefined {
  const byName = (n: string) => skills.find((k) => k.name.toLowerCase() === n.trim().toLowerCase());
  let active: Skill | undefined;
  for (const m of messages) {
    for (const p of m.parts) {
      if (m.role === 'user' && promptTrigger && p.type === 'text') {
        for (const match of p.text.matchAll(TRIGGER)) active = byName(match[2] as string) ?? active;
      } else if (m.role === 'assistant' && p.type === 'tool_call' && p.name === 'load_skill') {
        const arg = (p.args as { skill_name?: unknown } | undefined)?.skill_name;
        if (typeof arg === 'string') active = byName(arg.split('/')[0] as string) ?? active;
      }
    }
  }
  return active;
}

async function docsOf(dir: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const walk = async (d: string): Promise<void> => {
    for (const name of (await readdir(d).catch(() => [] as string[])).sort()) {
      if (name.startsWith('.')) continue;
      const path = join(d, name);
      const st = await stat(path).catch(() => undefined);
      if (st?.isDirectory()) await walk(path);
      else if (st?.isFile() && name !== 'SKILL.md' && DOC_TYPES.has(extname(name).toLowerCase())) {
        const rel = relative(dir, path).split(sep).join('/');
        out.set(rel.slice(0, rel.length - extname(rel).length), path);
      }
    }
  };
  await walk(dir);
  return out;
}

/** Finds skills (TFW-150): each immediate subfolder with a SKILL.md, folders in order, the first name wins. */
export async function discoverSkills(dirs: readonly string[], logger?: Logger): Promise<Skill[]> {
  const found: Skill[] = [];
  const seen = new Set<string>();
  for (const root of dirs) {
    for (const folder of (await readdir(root).catch(() => [] as string[])).sort()) {
      const dir = join(root, folder);
      const file = join(dir, 'SKILL.md');
      let text: string;
      try {
        text = await readFile(file, 'utf8');
      } catch {
        continue;
      }
      try {
        const { meta, body } = parseSkill(text, folder);
        if (meta.enabled === false) continue;
        const problems = skillProblems(meta, folder);
        if (problems.length) logger?.warn('skill does not follow the Agent Skills format; loaded anyway', { file, problems });
        const name = String(meta.name ?? folder).trim() || folder;
        if (seen.has(name.toLowerCase())) continue;
        seen.add(name.toLowerCase());
        const allowedTools = listOf(meta['allowed-tools']);
        const agents = listOf(meta.agents);
        found.push({ name, description: String(meta.description ?? '').trim(), dir, body, docs: await docsOf(dir), ...(allowedTools ? { allowedTools } : {}), ...(agents ? { agents } : {}) });
      } catch (err) {
        logger?.warn('skill could not be read; skipped', { file, error: describeError(err) });
      }
    }
  }
  return found;
}

/** Skills an agent may use: its `skills` list (or all), and the skill's own `agents` list. */
export function skillsFor(all: readonly Skill[], spec: Pick<AgentSpec, 'id' | 'skills'>): Skill[] {
  return all.filter((s) => (spec.skills === 'all' || spec.skills.some((n) => n.toLowerCase() === s.name.toLowerCase())) && (!s.agents || s.agents.includes(spec.id)));
}

/** The list in the system prompt (TFW-153). */
export function catalogBlock(skills: readonly Skill[]): string {
  if (!skills.length) return '';
  const lines = [
    '[Available Skills]',
    'Skills are instructions for particular kinds of task. When a task matches one, load it with load_skill("<name>") before you start, and follow it.',
    'A skill may have supporting documents: load one with load_skill("<name>/<document>").',
    'The user can also load a skill into a message by writing s/<name>.',
    '',
  ];
  for (const s of skills) {
    lines.push(`  - ${s.name}: ${s.description.length > 220 ? `${s.description.slice(0, 220)}...` : s.description}`);
    const byFolder = new Map<string, string[]>();
    for (const key of s.docs.keys()) {
      const slash = key.lastIndexOf('/');
      const folder = slash < 0 ? '.' : key.slice(0, slash);
      byFolder.set(folder, [...(byFolder.get(folder) ?? []), slash < 0 ? key : key.slice(slash + 1)]);
    }
    for (const [folder, stems] of byFolder) lines.push(`      (${folder}): ${stems.join(', ')}`);
  }
  return lines.join('\n');
}

/** A skill's text, or a document of it (TFW-154); when it is not there, what to say instead. */
export async function skillContent(skills: readonly Skill[], spec: string): Promise<string> {
  return (await readSkill(skills, spec)).text;
}

async function readSkill(skills: readonly Skill[], spec: string): Promise<{ found: boolean; text: string }> {
  const missing = (text: string) => ({ found: false, text });
  const at = spec.indexOf('/');
  const name = (at < 0 ? spec : spec.slice(0, at)).trim();
  const sub = at < 0 ? '' : spec.slice(at + 1).trim();
  const skill = skills.find((s) => s.name.toLowerCase() === name.toLowerCase());
  if (!skill) return missing(`No skill named '${name}'. Available: ${skills.map((s) => s.name).join(', ') || 'none'}.`);
  if (!sub) {
    const index = skill.docs.size ? `\n\nSupporting documents (load_skill("${skill.name}/<document>")): ${[...skill.docs.keys()].join(', ')}` : '';
    return { found: true, text: `--- [Skill: ${skill.name}] ---\n${skill.body}${index}\n--- [End Skill: ${skill.name}] ---` };
  }
  const key = [...skill.docs.keys()].find((k) => k.toLowerCase() === sub.toLowerCase());
  if (!key) return missing(`Skill '${skill.name}' has no document '${sub}'. Documents: ${[...skill.docs.keys()].join(', ') || 'none'}.`);
  try {
    return { found: true, text: `--- [Skill: ${skill.name} / ${key}] ---\n${(await readFile(skill.docs.get(key) as string, 'utf8')).trim()}\n--- [End Skill: ${skill.name} / ${key}] ---` };
  } catch (err) {
    return missing(`Skill '${skill.name}' document '${key}' could not be read: ${describeError(err)}`);
  }
}

export interface SkillSettings {
  enabled: boolean;
  dirs: string[];
  alwaysInject: string[];
  promptTrigger: boolean;
}

/**
 * The skills of an instance (spec 06 §4.12, architecture 05 §6): folders relative to the
 * instance folder (D-SKILLS-ROOT), watched so an edit applies to the next model call.
 */
export class SkillLibrary {
  private skills: Skill[] = [];
  private watchers: FSWatcher[] = [];
  private timer?: NodeJS.Timeout;
  private readonly baseDir: string;
  private readonly settings: () => SkillSettings;
  private readonly logger?: Logger;

  constructor(opts: { baseDir: string; settings: () => SkillSettings; logger?: Logger }) {
    this.baseDir = opts.baseDir;
    this.settings = opts.settings;
    if (opts.logger) this.logger = opts.logger;
  }

  current(): SkillSettings {
    return this.settings();
  }

  dirs(): string[] {
    return this.settings().dirs.map((d) => (isAbsolute(d) ? d : resolve(this.baseDir, d)));
  }

  all(): readonly Skill[] {
    return this.settings().enabled ? this.skills : [];
  }

  async reload(): Promise<number> {
    this.skills = this.settings().enabled ? await discoverSkills(this.dirs(), this.logger) : [];
    return this.skills.length;
  }

  /** Watches the skill folders (recursive), reloading 300 ms after the last change. */
  watch(onChange?: () => void): void {
    this.unwatch();
    for (const dir of this.dirs()) {
      try {
        const w = watch(dir, { recursive: true }, () => {
          clearTimeout(this.timer);
          this.timer = setTimeout(() => void this.reload().then(() => onChange?.(), (err: unknown) => this.logger?.warn('skills reload failed', { error: describeError(err) })), 300);
          this.timer.unref();
        });
        w.on('error', () => undefined);
        w.unref();
        this.watchers.push(w);
      } catch {
        // A folder that does not exist yet is simply not watched; config changes rescan.
      }
    }
  }

  unwatch(): void {
    for (const w of this.watchers) w.close();
    this.watchers = [];
    clearTimeout(this.timer);
  }
}

/** `load_skill` (TFW-155): r, low. */
export function loadSkillTool(library: () => SkillLibrary | undefined, agentOf: (id: string) => AgentSpec): ToolDefinition {
  return defineTool({
    name: 'load_skill',
    description: 'Load a skill\'s instructions by name (as listed under Available Skills), or one of its documents as "<skill>/<document>".',
    input: z.object({ skill_name: z.string().min(1) }),
    meta: { group: 'skills', modes: ['r'], criticality: 'low', permission: 'auto', idempotent: true },
    execute: async ({ skill_name }, ctx) => {
      const lib = library();
      if (!lib) return failure('Skills are unavailable on this instance.');
      const r = await readSkill(skillsFor(lib.all(), agentOf(ctx.session.agent)), skill_name);
      return r.found ? r.text : failure(r.text);
    },
  }) as ToolDefinition;
}

const TRIGGER = /(^|\s)s\/([A-Za-z0-9_-]+)(?=\s|$|[.,!?;:])/g;

/** Rewrites one user message: known `s/<name>` tokens are removed and the skills' text put first (TFW-157). */
export async function expandTriggers(text: string, skills: readonly Skill[]): Promise<string> {
  const names: string[] = [];
  const stripped = text.replace(TRIGGER, (whole, lead: string, name: string) => {
    const skill = skills.find((s) => s.name.toLowerCase() === name.toLowerCase());
    if (!skill) return whole;
    if (!names.includes(skill.name)) names.push(skill.name);
    return lead;
  });
  if (!names.length) return text;
  const blocks = await Promise.all(names.map(async (n) => `[Skill Loaded: ${n}]\n${await skillContent(skills, n)}`));
  return `${blocks.join('\n\n')}\n\n${stripped.trim()}`;
}

/**
 * The skills stage (order 200, after compaction): the catalog and `always_inject` skills go at
 * the end of the system prompt, and `s/<name>` in user messages loads that skill — for the model
 * call only; the stored conversation keeps what was typed.
 */
export function skillsStage(library: () => SkillLibrary | undefined): TurnStage {
  return {
    order: 200,
    async beforeModelCall(messages, ctx) {
      const lib = library();
      if (!lib) return messages;
      const skills = skillsFor(lib.all(), ctx.spec);
      if (!skills.length) return messages;
      const s = lib.current();
      const additions: string[] = [];
      if (ctx.tools.some((t) => t.name === 'load_skill')) additions.push(catalogBlock(skills));
      // Only skills this agent has and that exist; a missing name must not put an error text into the prompt (spec 06 D-12).
      for (const name of s.alwaysInject) if (skills.some((k) => k.name === name)) additions.push(await skillContent(skills, name));
      let out: Message[] = messages;
      if (additions.length && out[0]?.role === 'system_prompt') {
        const sys = out[0];
        const text = sys.parts.map((p) => (p.type === 'text' ? p.text : '')).join('');
        out = [{ ...sys, parts: [{ type: 'text', text: `${text}\n\n${additions.join('\n\n')}` }] }, ...out.slice(1)];
      }
      if (s.promptTrigger) {
        out = await Promise.all(out.map(async (m) => {
          if (m.role !== 'user' || !m.parts.some((p) => p.type === 'text' && p.text.includes('s/'))) return m;
          return { ...m, parts: await Promise.all(m.parts.map(async (p) => (p.type === 'text' ? { ...p, text: await expandTriggers(p.text, skills) } : p))) };
        }));
      }
      return out;
    },
    // While a skill with allowed-tools is active, the agent has only those tools.
    toolSelector({ spec, messages }) {
      const lib = library();
      if (!lib) return undefined;
      const skill = activeSkill(messages, skillsFor(lib.all(), spec), lib.current().promptTrigger);
      return skill?.allowedTools ? allowedToolsSelector(skill.allowedTools) : undefined;
    },
  };
}
