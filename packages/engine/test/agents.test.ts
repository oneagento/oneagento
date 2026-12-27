import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SchemaRegistry, buildConfig, getAt, referenceYaml, registerCoreSchema } from '@oneagento/config';
import { registerLlmSchema } from '@oneagento/llm';
import { AgentCatalog, registerAgentsSchema } from '../src/index.ts';

const reader = (config: Record<string, unknown>) => ({ get: <T,>(path: string) => config[path] as T });

describe('agent instruction_file (#33)', () => {
  it('reads the file relative to the instance folder; it replaces an inherited instruction', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agento-agents-'));
    writeFileSync(join(dir, 'support.md'), 'You answer support questions.\n');
    const catalog = new AgentCatalog(reader({ 'agents.catalog': [
      { id: 'base', instruction: 'Be brief.' },
      { id: 'support', extends: 'base', instructionFile: 'support.md' },
    ] }), { baseDir: dir });
    expect(catalog.get('support').instruction).toBe('You answer support questions.');
    expect(catalog.get('base').instruction).toBe('Be brief.');
    expect(catalog.problems()).toEqual([]);
  });

  it('does not load an agent whose file cannot be read', () => {
    const catalog = new AgentCatalog(reader({ 'agents.catalog': [{ id: 'kb', instructionFile: 'missing.md' }] }), { baseDir: mkdtempSync(join(tmpdir(), 'agento-agents-')) });
    expect(catalog.has('kb')).toBe(false);
    expect(catalog.problems()).toEqual([{ path: 'agents.catalog[kb]', message: expect.stringMatching(/instruction_file 'missing.md' cannot be read \(ENOENT\); the agent is not loaded/) }]);
  });
});

// P8-04 (fixer g5): the agents section as config sees it.
describe('agents.catalog in the config schema', () => {
  const registry = () => {
    const r = new SchemaRegistry();
    registerCoreSchema(r);
    registerLlmSchema(r);
    registerAgentsSchema(r);
    return r;
  };
  const load = (text: string) => buildConfig(registry(), { instance: { text, source: 'agento.yaml' }, env: {} });

  // spec 03 D22: the reference and JSON Schema are generated from AgentSpec, so they list every field.
  it('the generated reference and JSON Schema list the AgentSpec fields', () => {
    const r = registry();
    const text = referenceYaml(r.jsonSchemas());
    for (const field of ['instruction_file', 'escalate_to', 'knowledge', 'compaction', 'max_criticality', 'sub_agents', 'max_steps']) expect(text).toContain(field);
    const item = ((r.jsonSchemas().agents as { properties: { catalog: { items: { properties: Record<string, unknown> } } } }).properties.catalog.items.properties);
    expect(Object.keys(item)).toEqual(expect.arrayContaining(['id', 'tools', 'model', 'skills', 'knowledge', 'memory', 'budget', 'escalate_to']));
    // Nothing is defaulted on the config side: `extends` must still inherit what a child leaves out.
    const r2 = load('agents:\n  catalog:\n    - id: base\n      skills: [a]\n    - id: child\n      extends: base\n');
    expect(getAt(r2.config, 'agents.catalog[child]')).toEqual({ id: 'child', extends: 'base' });
    expect(new AgentCatalog(reader({ 'agents.catalog': getAt(r2.config, 'agents.catalog') })).get('child').skills).toEqual(['a']);
  });

  it('a bad value inside an agent drops that agent instead of loosening it to a default', () => {
    const r = load('agents:\n  catalog:\n    - id: reader\n      tools: {modes: [r], max_criticality: 7}\n    - id: ok\n      description: fine\n');
    expect((getAt(r.config, 'agents.catalog') as { id: string }[]).map((a) => a.id)).toEqual(['ok']);
    expect(r.issues.find((i) => i.path?.startsWith('agents.catalog[reader]'))).toMatchObject({ severity: 'error', message: expect.stringContaining('agents.catalog[reader] is left out') });
  });

  // ISS-077
  it('reports a dangling escalate_to, sub-agent, model id and fallback at load', () => {
    const r = load([
      'models:', '  - {id: primary, provider: p, model: m}', 'providers:', '  - {id: p, type: ollama}',
      'agents:', '  catalog:',
      '    - {id: helper, escalate_to: boss, model: {id: primary, fallback: [nope]}}',
      '    - {id: coder, model: {id: missing}, sub_agents: {allowed: true, specs: [helper, ghost]}}',
      '    - {id: fine, escalate_to: helper}', '',
    ].join('\n'));
    const found = r.issues.filter((i) => i.rule === 'agent-references').map((i) => [i.path, i.message]);
    expect(found).toEqual([
      ['agents.catalog[helper].escalate_to', "escalates to agent 'boss', which is not defined in agents.catalog"],
      ['agents.catalog[helper].model.fallback', "fallback 'nope' is not a registered model"],
      ['agents.catalog[coder].sub_agents.specs', "names agent 'ghost', which is not defined in agents.catalog"],
      ['agents.catalog[coder].model.id', "uses model 'missing', which is not registered under models"],
    ]);
  });
});
