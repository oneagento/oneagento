/** Deferred loading (`tools.deferred`): what is always shown, what is listed, and what `load_tools` does. */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { Message } from '@oneagento/contracts';
import { ToolRegistry, catalogBlock, collectExposure, coreSet, defineTool, describeLoad, exposeTools } from '../src/index.ts';
import type { LoadRequest, ToolDefinition } from '../src/index.ts';

const registry = new ToolRegistry();
const add = (name: string, group: string, meta: Partial<ToolDefinition['meta']> = {}, source = 'builtin', description = `${name} does a thing. More words.`) =>
  registry.add(defineTool({ name, description, input: z.object({}), meta: { group, modes: ['r'], criticality: 'low', permission: 'auto', ...meta }, execute: () => 'ok' }), { source });
add('load_tools', 'tool_search', { core: true });
add('memory_search', 'memory');
add('read_file', 'file_ops');
add('delete_file', 'file_ops', { modes: ['w'], criticality: 'high', permission: 'approval_required' });
add('ask_parent', 'subagents', { core: true });
add('gh_issue', 'memory', {}, 'mcp:github');
add('coder_run', 'memory', {}, 'worker:coder');

const settings = { enabled: true, coreGroups: ['memory'], alwaysLoad: [] as string[], maxCatalogChars: 6000 };
const tools = (...names: string[]) => registry.list().filter((t) => names.includes(t.name));
const permitted = new Map(registry.list().map((t) => [t.name, t]));

describe('tools that are always shown', () => {
  // TST-0506 TST-0508 TST-0510
  it('load_tools, core tools and the core groups; nothing else', () => {
    expect([...coreSet(registry, settings)].sort()).toEqual(['ask_parent', 'load_tools', 'memory_search']);
    expect([...coreSet(new ToolRegistry(), settings)]).toEqual(['load_tools']);
  });

  // TST-0507
  it('a tool named in always_load, whatever its group; an unknown name is ignored', () => {
    const core = coreSet(registry, { ...settings, coreGroups: [], alwaysLoad: ['delete_file', 'nope'] });
    expect([...core].sort()).toEqual(['ask_parent', 'delete_file', 'load_tools']);
  });

  // TST-0509
  it('never tools of an MCP server or a worker because of their group', () => {
    const core = coreSet(registry, { ...settings, alwaysLoad: ['gh_issue'] });
    expect(core.has('gh_issue')).toBe(false);
    expect(core.has('coder_run')).toBe(false);
  });

  // TST-0521
  it("the tools an agent always has (tools.always), for that agent only", () => {
    expect(coreSet(registry, settings, ['read_file', 'gh_issue', 'nope'])).toEqual(new Set(['load_tools', 'ask_parent', 'gh_issue', 'memory_search', 'read_file']));
    expect(coreSet(registry, settings).has('read_file')).toBe(false);
  });
});

describe('the list of tools to load', () => {
  // TST-0511
  it('is empty when there is nothing to load', () => {
    expect(catalogBlock([], 6000)).toBe('');
  });

  // TST-0512 TST-0513
  it('groups them, with what each does and how risky it is, and says how to load them', () => {
    const block = catalogBlock(tools('read_file', 'delete_file'), 6000);
    expect(block).toMatch(/ {2}file_ops:\n {4}- delete_file +\[w\/hi!\] +delete_file does a thing\.\n {4}- read_file +\[r\/lo\] +read_file does a thing\.\n/);
    expect(block).toContain('load_tools(');
    expect(block).not.toContain('memory_search');
    expect(block).not.toContain('More words');
  });

  // TST-0514
  it('leaves out whole groups when it gets too long, says how many, and never cuts a line', () => {
    const many = new ToolRegistry();
    for (let i = 0; i < 30; i++) many.add(defineTool({ name: `tool_${i}`, description: 'A'.repeat(80), input: z.object({}), meta: { group: `group_${i}`, modes: ['r'], criticality: 'low', permission: 'auto' }, execute: () => '' }));
    const block = catalogBlock(many.list(), 1500);
    expect(block.length).toBeLessThan(1500);
    const rows = block.split('\n').filter((l) => l.startsWith('    - '));
    expect(rows.length).toBeGreaterThan(1);
    for (const row of rows) expect(row).toMatch(/\[r\/lo\] +A{80}$/);
    expect(block).toContain(`…and ${30 - rows.length} more group(s) not shown`);
  });

  // TST-0522
  it('its examples name only tools and groups of the list', () => {
    const block = catalogBlock(tools('read_file', 'delete_file', 'gh_issue'), 6000);
    expect(block).toContain('load_tools(names=["delete_file"])');
    expect(block).toContain('load_tools(groups=["file_ops"]');
    expect(block).toContain('load_tools(query="issue")');
  });
});

describe('between turns', () => {
  const call = (name: string) => ({ role: 'assistant', parts: [{ type: 'tool_call', callId: 'c', name, args: {} }] }) as unknown as Message;
  const result = (name: string) => ({ role: 'tool', parts: [{ type: 'tool_result', callId: 'c', name, status: 'ok', content: [] }] }) as unknown as Message;

  // TST-0516 TST-0517 TST-0520
  it('a loaded tool the history no longer mentions goes; the ones always shown stay', () => {
    const core = coreSet(registry, settings);
    const shown = new Set([...core, 'read_file', 'delete_file']);
    expect(collectExposure(shown, core, [{ role: 'user', parts: [{ type: 'text', text: 'read_file please' }] } as unknown as Message])).toEqual(['read_file', 'delete_file']);
    expect(shown).toEqual(core);
  });

  // TST-0518 TST-0519
  it('one that a call or a result still names stays', () => {
    const shown = new Set(['read_file', 'delete_file', 'gh_issue']);
    expect(collectExposure(shown, new Set(), [call('read_file'), result('gh_issue')])).toEqual(['delete_file']);
    expect([...shown]).toEqual(['read_file', 'gh_issue']);
  });
});

describe('load_tools', () => {
  const load = (req: LoadRequest, shown = new Set(coreSet(registry, settings)), may = permitted) => ({ text: describeLoad(exposeTools(registry, may, shown, req)), shown });

  // TST-0515 TST-0527 TST-0530
  it('adds what is asked for, once', () => {
    const first = load({ names: ['read_file'] });
    expect(first.text).toBe('Loaded 1 tool(s) — callable right now, in this turn:\n  - read_file [r/lo]');
    const second = load({ names: ['read_file', 'delete_file'] }, first.shown);
    expect(second.text).toContain('Loaded 1 tool(s)');
    expect(second.text).toContain('Already loaded: read_file');
    expect([...second.shown]).toEqual(expect.arrayContaining(['load_tools', 'read_file', 'delete_file']));
  });

  // TST-0528
  it('says so when nothing matches', () => {
    expect(load({ query: 'coffee machine' }).text).toContain('No tool matched');
  });

  // TST-0529
  it('null counts as not given, for every field', () => {
    const r = load({ query: null, names: null, groups: ['file_ops'], mode: null, max_criticality: null, limit: null });
    expect(r.text).toContain('Loaded 2 tool(s)');
  });

  it('searches names, descriptions and groups, within the mode, the risk and the number asked for', () => {
    expect([...load({ query: 'FILE' }, new Set()).shown].sort()).toEqual(['delete_file', 'read_file']);
    expect([...load({ query: 'file', mode: 'r' }, new Set()).shown]).toEqual(['read_file']);
    expect([...load({ max_criticality: 'low', groups: ['file_ops'] }, new Set()).shown]).toEqual(['read_file']);
    expect([...load({ limit: 1 }, new Set()).shown]).toEqual(['coder_run']);
  });

  it('gives nothing the conversation may not use', () => {
    const r = load({ names: ['delete_file', 'nope'] }, new Set(), new Map([...permitted].filter(([n]) => n !== 'delete_file')));
    expect(r.text).toBe("Not loaded — you don't hold these in this session: delete_file\nNo such tool: nope");
    expect([...r.shown]).toEqual([]);
  });
});
