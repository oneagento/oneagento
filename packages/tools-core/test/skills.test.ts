import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Message } from '@oneagento/contracts';
import { SkillLibrary, activeSkill, allowedToolsSelector, catalogBlock, discoverSkills, expandTriggers, parseSkill, skillContent, skillProblems, skillsFor, skillsStage } from '../src/skills.ts';

let dir: string;
const write = (path: string, text: string) => {
  mkdirSync(join(dir, path, '..'), { recursive: true });
  writeFileSync(join(dir, path), text);
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'agento-skills-'));
  write('skills/release/SKILL.md', '---\nname: release\ndescription: How to cut a release of this project.\nallowed-tools: [run_command, read_file]\n---\n# Release\n1. Bump the version.\n2. Tag it.\n');
  write('skills/release/checklists/final.md', '- [ ] changelog\n');
  write('skills/release/.hidden.md', 'x');
  write('skills/old/SKILL.md', '---\nname: old\nenabled: false\n---\nbody');
  write('skills/plain/SKILL.md', 'Just text, no frontmatter.');
  write('skills/ops-only/SKILL.md', '---\nname: ops-only\ndescription: For the ops agent.\nagents: ops\n---\nOps steps.');
  // Not YAML, but Python's key: value lines still work.
  write('skills/legacy/SKILL.md', '---\nname: legacy\ndescription: "Uses: colons [and brackets"\n---\nLegacy body.');
  write('more/release/SKILL.md', '---\nname: release\ndescription: a second release skill (ignored: first wins)\n---\nignored');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('skills (spec 06 §4.12)', () => {
  it('parses Agent Skills frontmatter, and plain files', () => {
    expect(parseSkill('---\nname: a\ndescription: b\n---\nbody', 'f')).toEqual({ meta: { name: 'a', description: 'b' }, body: 'body' });
    expect(parseSkill('no frontmatter', 'folder')).toEqual({ meta: { name: 'folder', description: '' }, body: 'no frontmatter' });
  });

  it('discovers skills folder by folder: disabled skipped, first name wins, documents indexed', async () => {
    const skills = await discoverSkills([join(dir, 'skills'), join(dir, 'more'), join(dir, 'missing')]);
    expect(skills.map((s) => s.name)).toEqual(['legacy', 'ops-only', 'plain', 'release']);
    const release = skills.find((s) => s.name === 'release');
    expect(release).toMatchObject({ description: 'How to cut a release of this project.', allowedTools: ['run_command', 'read_file'] });
    expect([...(release?.docs.keys() ?? [])]).toEqual(['checklists/final']);
    expect(skills.find((s) => s.name === 'legacy')?.description).toBe('Uses: colons [and brackets');
  });

  it('lists skills for an agent, loads them and their documents, and explains what is missing', async () => {
    const all = await discoverSkills([join(dir, 'skills')]);
    expect(skillsFor(all, { id: 'assistant', skills: 'all' }).map((s) => s.name)).not.toContain('ops-only');
    expect(skillsFor(all, { id: 'ops', skills: ['ops-only', 'release'] }).map((s) => s.name)).toEqual(['ops-only', 'release']);
    const catalog = catalogBlock(skillsFor(all, { id: 'assistant', skills: 'all' }));
    expect(catalog.split('\n')[0]).toBe('[Available Skills]');
    expect(catalog).toContain('  - release: How to cut a release of this project.');
    expect(catalog).toContain('      (checklists): final');
    expect(catalogBlock([])).toBe('');
    expect(await skillContent(all, 'Release')).toMatch(/^--- \[Skill: release\] ---\n# Release[\s\S]*checklists\/final\n--- \[End Skill: release\] ---$/);
    expect(await skillContent(all, 'release/CHECKLISTS/final')).toBe('--- [Skill: release / checklists/final] ---\n- [ ] changelog\n--- [End Skill: release / checklists/final] ---');
    expect(await skillContent(all, 'nope')).toMatch(/^No skill named 'nope'\. Available: /);
    expect(await skillContent(all, 'release/nope')).toBe("Skill 'release' has no document 'nope'. Documents: checklists/final.");
  });

  it('expands s/<name> in a message: known names only, once each', async () => {
    const all = await discoverSkills([join(dir, 'skills')]);
    const out = await expandTriggers('please s/release now, and s/release again; leave s/unknown and https://x/s/release-notes alone', all);
    expect(out.match(/\[Skill Loaded: release\]/g)).toHaveLength(1);
    expect(out.endsWith('please  now, and  again; leave s/unknown and https://x/s/release-notes alone')).toBe(true);
    expect(await expandTriggers('nothing here', all)).toBe('nothing here');
  });
});

describe('s/<name> before a model call', () => {
  const user = (text: string): Message => ({ id: 'm1', sessionId: 's', seq: 1, role: 'user', parts: [{ type: 'text', text }], meta: {}, createdAt: 0 });
  /** What the model is shown for `text`, with these settings. */
  async function shown(text: string, over: Partial<{ enabled: boolean; dirs: string[]; promptTrigger: boolean }> = {}): Promise<string> {
    const library = new SkillLibrary({ baseDir: dir, settings: () => ({ enabled: true, dirs: ['skills'], alwaysInject: [], promptTrigger: true, ...over }) });
    await library.reload();
    const messages = [user(text)];
    const out = await skillsStage(() => library).beforeModelCall?.(messages, { spec: { id: 'assistant', skills: 'all' }, tools: [] } as never);
    const part = out?.[0]?.parts[0];
    return part?.type === 'text' ? part.text : '';
  }

  // TST-0108 TST-0109 TST-0110 TST-0111 TST-0114
  it.each([
    ['there are no skills', 's/release now', { dirs: ['missing'] }],
    ['skills are switched off', 's/release now', { enabled: false }],
    ['the trigger is switched off', 's/release now', { promptTrigger: false }],
    ['nothing is named', 'release it now', {}],
    ['the name is unknown', 's/not-a-real-skill now', {}],
  ])('leaves the text alone when %s', async (_why, text, over) => {
    expect(await shown(text, over)).toBe(text);
  });

  // TST-0112 TST-0113
  it('puts each named skill first, in the order they were named, and keeps the words around', async () => {
    const out = await shown('please s/release then s/legacy today');
    expect(out.indexOf('[Skill Loaded: release]')).toBe(0);
    expect(out.indexOf('[Skill Loaded: legacy]')).toBeGreaterThan(out.indexOf('1. Bump the version.'));
    expect(out).toContain('Legacy body.');
    expect(out.endsWith('please  then  today')).toBe(true);
  });
});

describe('skills narrow the tools while active, and follow the Agent Skills format (ISS-042, ISS-062)', () => {
  const m = (role: Message['role'], parts: Message['parts']): Message => ({ id: `m${Math.random()}`, sessionId: 's', seq: 1, role, parts, meta: {}, createdAt: 0 });
  const loaded = (name: string) => m('assistant', [{ type: 'tool_call', callId: 'c', name: 'load_skill', args: { skill_name: name } }]);

  it('reports frontmatter that breaks the Agent Skills rules, and accepts frontmatter that keeps them', () => {
    expect(skillProblems({ name: 'release', description: 'How to cut a release.' }, 'release')).toEqual([]);
    expect(skillProblems({ name: 'Release_Notes', description: '' }, 'notes')).toEqual([
      "name 'Release_Notes' should be lowercase letters, digits and single hyphens",
      "name 'Release_Notes' differs from its folder 'notes'",
      'description is missing',
    ]);
    expect(skillProblems({ name: 'x', description: 'd'.repeat(1025), 'allowed-tools': 5 }, 'x')).toEqual(['description is longer than 1024 characters', 'allowed-tools should be a list of tool names']);
  });

  it('maps allowed-tools to a selector: our names as given, Claude Code names translated, load_skill kept', () => {
    expect(allowedToolsSelector(['read_file', 'Bash(git:*)', 'Grep'])).toEqual({ names: ['load_skill', 'read_file', 'run_command', 'search_files'] });
  });

  it('the active skill is the last one loaded since the latest user message, by load_skill or s/<name>', async () => {
    const skills = await discoverSkills([join(dir, 'skills')]);
    const release = skills.find((k) => k.name === 'release');
    expect(activeSkill([m('user', [{ type: 'text', text: 'hi' }])], skills, true)).toBeUndefined();
    expect(activeSkill([m('user', [{ type: 'text', text: 'ship it' }]), loaded('release/checklists/final')], skills, true)).toBe(release);
    expect(activeSkill([m('user', [{ type: 'text', text: 's/release now' }])], skills, true)).toBe(release);
    expect(activeSkill([m('user', [{ type: 'text', text: 's/release now' }])], skills, false)).toBeUndefined();
    expect(activeSkill([m('user', [{ type: 'text', text: 'x' }]), loaded('release'), loaded('legacy')], skills, true)?.name).toBe('legacy');
  });

  it("the skills stage narrows the turn's tools to the active skill's allowed-tools, and leaves them alone otherwise", async () => {
    const library = new SkillLibrary({ baseDir: dir, settings: () => ({ enabled: true, dirs: ['skills'], alwaysInject: [], promptTrigger: true }) });
    await library.reload();
    const stage = skillsStage(() => library);
    const spec = { id: 'assistant', skills: 'all' } as never;
    const ctx = (messages: Message[]) => ({ session: {} as never, spec, messages });
    expect(await stage.toolSelector?.(ctx([m('user', [{ type: 'text', text: 'ship it' }]), loaded('release')]))).toEqual({ names: ['load_skill', 'run_command', 'read_file'] });
    // A skill without allowed-tools does not narrow anything.
    expect(await stage.toolSelector?.(ctx([m('user', [{ type: 'text', text: 'x' }]), loaded('legacy')]))).toBeUndefined();
  });
});
