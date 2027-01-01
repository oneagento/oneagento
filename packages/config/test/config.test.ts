import { describe, expect, it, vi } from 'vitest';
import { parse as parseYamlText } from 'yaml';
import { z } from 'zod';
import {
  ConfigService, MemoryOverlayStore, MemorySecretStore, SchemaRegistry, SecretResolver, applyOverlay, buildConfig, deepMerge, envLayer, flatten, getAt, matchGlob, meta,
  parsePath, parseYaml, registerCoreSchema, secretRef, setAt,
  CONFIG_MIGRATIONS, referenceYaml,
} from '../src/index.ts';
import type { OverlayEntry, OverlayStore } from '../src/index.ts';
import type { Actor, LoadInput } from '../src/index.ts';

function registry(): SchemaRegistry {
  const r = new SchemaRegistry();
  registerCoreSchema(r);
  r.section(
    'models',
    z
      .array(z.object({ id: z.string(), provider: z.string(), model: z.string(), api_key: secretRef(), temperature: z.number().min(0).max(2).default(0) }))
      .default([])
      .meta(meta({ impact: 'next_turn', mutableBy: 'agent_with_approval' })),
  );
  r.section(
    'channels',
    z
      .object({
        telegram: z
          .object({ enabled: z.boolean().default(false), allowed_users: z.array(z.string()).default([]) })
          .prefault({})
          .meta(meta({ impact: 'live' })),
      })
      .prefault({}),
  );
  r.section('agent', z.object({ name: z.string().default('assistant').meta(meta({ impact: 'next_turn', mutableBy: 'agent' })) }).prefault({}));
  return r;
}

const operator: Actor = { kind: 'operator', id: 'op', via: 'api' };
const agent: Actor = { kind: 'agent', id: 'sess-1', via: 'agent' };

const PROFILES: Record<string, string> = {
  public_chatbot: 'server:\n  host: 0.0.0.0\nchannels:\n  telegram:\n    enabled: false\nlocks: ["server.**"]\n',
  eu: 'logging:\n  level: warn\n',
};

function service(yaml: string, env: Record<string, string> = {}, store: OverlayStore = new MemoryOverlayStore()) {
  const state = { yaml, env };
  const sources = (): Omit<LoadInput, 'overlay'> => ({
    instance: { text: state.yaml, source: 'agento.yaml' },
    profile: (name) => (PROFILES[name] ? { text: PROFILES[name], source: `profiles/${name}.yaml` } : undefined),
    env: state.env,
  });
  return { svc: new ConfigService({ registry: registry(), store, sources, now: () => 1000 }), state, store };
}

describe('paths', () => {
  it('parses selectors, keeping dots inside brackets', () => {
    expect(parsePath('models[gpt-4.1].params.temperature')).toEqual(['models', '[gpt-4.1]', 'params', 'temperature']);
  });

  // TST-0065
  it('gets and sets through identified lists; a selector never creates an item', () => {
    const data = { models: [{ id: 'primary', model: 'a' }] };
    expect(getAt(data, 'models[primary].model')).toBe('a');
    expect(setAt(data, 'models[primary].model', 'b')).toBe(true);
    expect(setAt(data, 'models[missing].model', 'c')).toBe(false);
    expect(data.models).toEqual([{ id: 'primary', model: 'b' }]);
  });

  // TST-0821
  it('merges maps by key and identified lists by id; plain lists replace', () => {
    const merged = deepMerge(
      { a: { x: 1, y: 2 }, models: [{ id: 'p', model: 'a' }], tags: ['one'] },
      { a: { y: 3 }, models: [{ id: 'p', temperature: 1 }, { id: 'q', model: 'b' }], tags: ['two'] },
    );
    expect(merged).toEqual({ a: { x: 1, y: 3 }, models: [{ id: 'p', model: 'a', temperature: 1 }, { id: 'q', model: 'b' }], tags: ['two'] });
  });

  it('globs: * one segment, ** any depth, a pattern covers its subtree', () => {
    expect(matchGlob('security', 'security.bind_host')).toBe(true);
    expect(matchGlob('server.**', 'server.public.port')).toBe(true);
    expect(matchGlob('channels.*.enabled', 'channels.telegram.enabled')).toBe(true);
    expect(matchGlob('channels.*.enabled', 'channels.telegram.token')).toBe(false);
    expect(matchGlob('models[*].api_key', 'models[primary].api_key')).toBe(true);
    expect(matchGlob('**', 'anything.at.all')).toBe(true);
    expect(matchGlob('agent', 'agents.default')).toBe(false);
  });

  it('flattens identified lists by id', () => {
    expect([...flatten({ models: [{ id: 'p', model: 'a' }], tags: ['x'] }).keys()]).toEqual(['models[p].id', 'models[p].model', 'tags']);
  });
});

describe('sources', () => {
  it('malformed YAML never throws: empty config plus an error with a line', () => {
    const r = parseYaml('server:\n  host: [unclosed\n', 'agento.yaml');
    expect(r.data).toEqual({});
    expect(r.issues[0]).toMatchObject({ severity: 'error', source: 'agento.yaml' });
  });

  it('env overrides map to nested keys, list items by id, and *_FILE', () => {
    const fileSide = { models: [{ id: 'primary', provider: 'ollama', model: 'a' }] };
    const { data } = envLayer(
      { AGENTO__SERVER__PORT: '9000', AGENTO__MODELS__primary__MODEL: 'qwen3', AGENTO__MODELS__primary__API_KEY_FILE: '/run/secrets/k', OTHER: 'x' },
      fileSide,
      (p) => (p === '/run/secrets/k' ? 'sekret\n' : undefined),
    );
    expect(data).toEqual({ server: { port: 9000 }, models: [{ id: 'primary', model: 'qwen3', api_key: 'sekret' }] });
  });
});

describe('layering', () => {
  // TST-0043
  it('applies defaults → profiles → file → env, and records where each value came from', () => {
    const { svc } = service('profile: [public_chatbot, eu]\nserver:\n  port: 8080\n', { AGENTO__LOGGING__LEVEL: 'debug' });
    expect(svc.get('server.host')).toBe('0.0.0.0');
    expect(svc.get('server.port')).toBe(8080);
    expect(svc.get('logging.level')).toBe('debug');
    expect(svc.get('server.shutdown_budget_ms')).toBe(8000);
    expect(svc.explain('server.host').layer).toBe('profile:public_chatbot');
    expect(svc.explain('server.port').layer).toBe('file');
    expect(svc.explain('logging.level').layer).toBe('env');
    expect(svc.explain('server.shutdown_budget_ms').layer).toBe('default');
    expect(svc.profiles()).toEqual(['public_chatbot', 'eu']);
  });

  // TST-0822
  it('an unknown profile is a warning, not a failure', () => {
    const { svc } = service('profile: nope\n');
    expect(svc.issues().some((i) => i.message.includes("unknown profile 'nope'"))).toBe(true);
    expect(svc.get('server.host')).toBe('127.0.0.1');
  });

  it('an invalid value falls back to its default and is reported with file and line', () => {
    const { svc } = service('server:\n  port: "not-a-port"\nlogging:\n  level: info\n');
    expect(svc.get('server.port')).toBe(14014);
    const issue = svc.issues().find((i) => i.path === 'server.port');
    expect(issue).toMatchObject({ severity: 'warning', source: 'agento.yaml', line: 2 });
  });

  it('an invalid security value is reported as an error and falls back to the safe default', () => {
    const { svc } = service('server:\n  host: 12345\n');
    expect(svc.get('server.host')).toBe('127.0.0.1');
    expect(svc.issues().find((i) => i.path === 'server.host')?.severity).toBe('error');
  });

  it('a list item missing a required field is dropped; the rest of the list survives', () => {
    const { svc } = service('models:\n  - id: good\n    provider: ollama\n    model: qwen3\n  - id: bad\n    provider: ollama\n');
    expect((svc.get('models') as unknown[]).length).toBe(1);
    expect(svc.issues().some((i) => i.path?.startsWith('models[bad]'))).toBe(true);
  });

  it('unknown keys get a did-you-mean hint with a line number', () => {
    const { svc } = service('server:\n  prot: 9000\n');
    expect(svc.issues().find((i) => i.path === 'server.prot')).toMatchObject({ message: "unknown setting — did you mean 'port'?", line: 2 });
  });
});

describe('runtime overlay', () => {
  it('drops a runtime change when the file value under it changed, keeps it otherwise', () => {
    const entry = { path: 'agent.name', value: 'runtime', baseline: 'from-file', actor: operator, createdAt: 0 };
    expect(applyOverlay({ agent: { name: 'from-file' } }, [entry]).applied).toHaveLength(1);
    expect(applyOverlay({ agent: { name: 'new-from-file' } }, [entry]).dropped).toHaveLength(1);
    expect(applyOverlay({ agent: { name: 'new-from-file' } }, [entry], false).merged).toEqual({ agent: { name: 'runtime' } });
  });

  it('survives a restart through the store and is reported as the runtime layer', () => {
    const { svc, store } = service('agent:\n  name: base\n');
    svc.patch([{ path: 'agent.name', value: 'renamed' }], operator);
    const { svc: restarted } = service('agent:\n  name: base\n', {}, store);
    expect(restarted.get('agent.name')).toBe('renamed');
    expect(restarted.explain('agent.name').layer).toBe('runtime');
  });

  it('keeps the settings of a running agent when its file can no longer be read', () => {
    const { svc, state, store } = service('agent:\n  name: base\nlocks: [server]\n');
    svc.patch([{ path: 'channels.telegram.allowed_users', value: ['a'] }], operator);
    for (const broken of ['agent: { name: x', '- a list', '', '  \n']) {
      state.yaml = broken;
      const done = svc.reload();
      expect(done.refused, broken).toHaveLength(1);
      expect(done.changed).toEqual([]);
      expect([svc.get('agent.name'), svc.locks(), store.list().length]).toEqual(['base', ['server'], 1]);
      expect(svc.issues()[0]).toMatchObject({ severity: 'error', message: expect.stringContaining('the settings from before stay in use') });
    }
    // A change made meanwhile, from the web app for example, goes on top of the good settings.
    state.yaml = 'agent: { name: x';
    expect(svc.patch([{ path: 'channels.telegram.allowed_users', value: ['b'] }], operator).applied).toHaveLength(1);
    expect([svc.get('agent.name'), svc.get('channels.telegram.allowed_users'), svc.locks()]).toEqual(['base', ['b'], ['server']]);
    state.yaml = 'agent:\n  name: fixed\n';
    expect(svc.reload()).toEqual({ changed: expect.arrayContaining(['agent.name']), pendingRestart: [], refused: [] });
    expect([svc.get('agent.name'), svc.issues()]).toEqual(['fixed', []]);
  });

  it('keeps them too when an included file or a profile is gone, but not for what was missing from the start', () => {
    const files: Record<string, string | undefined> = { '/i/more.yaml': 'agent:\n  name: included\n' };
    let text = 'include: [more.yaml]\n';
    let profile: string | undefined = 'locks: [server]\n';
    let built = 0;
    const svc = new ConfigService({
      registry: registry(), store: new MemoryOverlayStore(), onBuilt: () => built++,
      sources: () => ({ instance: { text, source: '/i/agento.yaml' }, profile: (n) => (n === 'mine' && profile ? { text: profile, source: '/i/profiles/mine.yaml' } : undefined), readFile: (p) => files[p], env: {} }),
    });
    files['/i/more.yaml'] = undefined;
    expect(svc.reload().refused[0]?.message).toContain("'more.yaml' could not be read");
    expect(svc.get('agent.name')).toBe('included');
    files['/i/more.yaml'] = 'agent:\n  name: again\n';
    text = 'profile: mine\ninclude: [more.yaml]\n';
    expect(svc.reload().refused).toEqual([]);
    expect([svc.get('agent.name'), svc.locks()]).toEqual(['again', ['server']]);
    profile = undefined;
    expect(svc.reload().refused[0]?.message).toContain("unknown profile 'mine'");
    expect(svc.locks()).toEqual(['server']);
    expect(built).toBe(3);

    // Started with a profile that does not exist: that is known, and other changes still come through.
    const { svc: other, state } = service('profile: nope\nagent:\n  name: a\n');
    state.yaml = 'profile: nope\nagent:\n  name: b\n';
    expect(other.reload()).toMatchObject({ changed: ['agent.name'], refused: [] });
  });

  it('a file that cannot be read at the start takes no runtime change away', () => {
    const store = new MemoryOverlayStore();
    service('agent:\n  name: base\n', {}, store).svc.patch([{ path: 'agent.name', value: 'renamed' }], operator);
    service('agent: { name', {}, store);
    expect(store.list()).toHaveLength(1);
    expect(service('agent:\n  name: base\n', {}, store).svc.get('agent.name')).toBe('renamed');
  });

  it('reload after a file edit drops the stale runtime change', () => {
    const { svc, state } = service('agent:\n  name: base\n');
    svc.patch([{ path: 'agent.name', value: 'renamed' }], operator);
    state.yaml = 'agent:\n  name: edited-in-file\n';
    svc.reload();
    expect(svc.get('agent.name')).toBe('edited-in-file');
    expect(svc.issues().some((i) => i.path === 'agent.name' && i.severity === 'info')).toBe(true);
  });
});

describe('ConfigService.patch', () => {
  // TST-0044 TST-0059
  it('applies a live change and notifies only matching subscribers with leaf paths', () => {
    const { svc } = service('');
    const seen: string[] = [];
    const other: string[] = [];
    svc.subscribe('channels.telegram', (changes) => seen.push(...changes.map((c) => c.path)));
    svc.subscribe('models', (changes) => other.push(...changes.map((c) => c.path)));
    const result = svc.patch([{ path: 'channels.telegram.enabled', value: true }], operator);
    expect(result).toMatchObject({ applied: [{ path: 'channels.telegram.enabled', impact: 'live' }], rejected: [], impact: 'live' });
    expect(svc.get('channels.telegram.enabled')).toBe(true);
    expect(seen).toEqual(['channels.telegram.enabled']);
    expect(other).toEqual([]);
  });

  it('rejects invalid values and leaves the config unchanged', () => {
    const { svc, store } = service('');
    const result = svc.patch([{ path: 'logging.level', value: 'loud' }], operator);
    expect(result.applied).toEqual([]);
    expect(result.rejected[0]?.path).toBe('logging.level');
    expect(svc.get('logging.level')).toBe('info');
    expect(store.list()).toEqual([]);
  });

  it('a restart-only key is stored but not applied live, even when patched through a nested path', () => {
    const { svc } = service('');
    const result = svc.patch([{ path: 'server.port', value: 9999 }], operator);
    expect(result.impact).toBe('restart');
    expect(result.pendingRestart).toEqual(['server.port']);
    expect(svc.get('server.port')).toBe(14014);
    expect(svc.explain('server.port').pendingRestart).toBe(9999);
  });

  it('locks refuse changes; locks themselves cannot be changed at runtime', () => {
    const { svc } = service('profile: public_chatbot\n');
    expect(svc.patch([{ path: 'server.port', value: 1 }], operator).rejected[0]?.reason).toContain('config_locked');
    expect(svc.patch([{ path: 'locks', value: [] }], operator).rejected[0]?.reason).toContain('cannot be changed at runtime');
    expect(svc.explain('server.port').locked).toBe(true);
  });

  it('locks: ["**"] makes a fully pre-defined deployment', () => {
    const { svc } = service('locks: ["**"]\n');
    const result = svc.patch([{ path: 'agent.name', value: 'x' }, { path: 'channels.telegram.enabled', value: true }], operator);
    expect(result.applied).toEqual([]);
    expect(result.rejected).toHaveLength(2);
  });

  it('enforces who may change a key: agent, agent with approval, operator only', () => {
    const { svc } = service('models:\n  - id: primary\n    provider: ollama\n    model: a\n');
    expect(svc.patch([{ path: 'agent.name', value: 'self-named' }], agent).applied).toHaveLength(1);
    expect(svc.patch([{ path: 'models[primary].model', value: 'b' }], agent).rejected[0]?.reason).toContain('approval');
    expect(svc.patch([{ path: 'models[primary].model', value: 'b' }], { ...agent, approved: true }).applied).toHaveLength(1);
    expect(svc.patch([{ path: 'channels.telegram.enabled', value: true }], agent).rejected[0]?.reason).toContain('operator');
    expect(svc.get('models[primary].model')).toBe('b');
  });

  // P8-04 (spec 02 D-09, D-06): writing a parent path changes its children, so their rules apply.
  // TST-0055
  it('a change to a whole section obeys the locks and rules of every setting it changes', () => {
    const { svc } = service('locks: ["server.port"]\nmodels:\n  - id: primary\n    provider: ollama\n    model: a\n');
    const port = svc.get<number>('server.port');
    const host = svc.get<string>('server.host');
    const locked = svc.patch([{ path: 'server', value: { ...svc.get<Record<string, unknown>>('server'), port: port + 1 } }], operator);
    expect(locked.rejected[0]?.reason).toMatch(/^server\.port: locked/);
    expect(svc.get('server.port')).toBe(port);
    // Sending the locked value unchanged is fine.
    expect(svc.patch([{ path: 'server', value: { ...svc.get<Record<string, unknown>>('server'), host } }], operator).rejected).toEqual([]);
    // An agent cannot reach an operator-only key through its section.
    const entry = svc.get<Record<string, unknown>>('models[primary]');
    expect(svc.patch([{ path: 'models[primary]', value: { ...entry, model: 'b' } }], { ...agent, approved: true }).applied).toHaveLength(1);
    expect(svc.patch([{ path: 'models[primary]', value: { ...entry, api_key: '${secret:OTHER}' } }], { ...agent, approved: true }).rejected[0]?.reason).toMatch(/^models\[primary\]\.api_key: only an operator/);
    // The impact reported is that of the slowest setting changed.
    const both = svc.patch([{ path: 'server', value: { ...svc.get<Record<string, unknown>>('server'), shutdown_budget_ms: 9000 } }], operator);
    expect(both.applied[0]?.impact).toBe(svc.explain('server.shutdown_budget_ms').impact);
  });

  it('rejects unknown settings and paths to items that do not exist', () => {
    const { svc } = service('');
    expect(svc.patch([{ path: 'nope.nothing', value: 1 }], operator).rejected[0]?.reason).toBe('unknown setting');
    expect(svc.patch([{ path: 'models[ghost].model', value: 'x' }], operator).rejected[0]?.reason).toContain('does not exist');
  });

  it('removing a runtime change restores the configured value; reset clears everything', () => {
    const { svc } = service('agent:\n  name: base\n');
    svc.patch([{ path: 'agent.name', value: 'a' }, { path: 'channels.telegram.enabled', value: true }], operator);
    svc.patch([{ path: 'agent.name', value: undefined }], operator);
    expect(svc.get('agent.name')).toBe('base');
    svc.reset();
    expect(svc.get('channels.telegram.enabled')).toBe(false);
  });

  it('redacts secrets in explanations but shows references', () => {
    const { svc } = service('models:\n  - id: a\n    provider: openai\n    model: m\n    api_key: sk-literal\n  - id: b\n    provider: openai\n    model: m\n    api_key: "${secret:OPENAI}"\n');
    expect(svc.explain('models[a].api_key').value).toBe('***');
    expect(svc.explain('models[b].api_key').value).toBe('${secret:OPENAI}');
  });

  // TST-0060
  it('snapshots are immutable and versioned', () => {
    const { svc } = service('');
    const snap = svc.snapshot();
    expect(() => ((snap.values.agent as { name: string }).name = 'x')).toThrow();
    svc.patch([{ path: 'agent.name', value: 'y' }], operator);
    expect(snap.get('agent.name')).toBe('assistant');
    expect(svc.snapshot().version).toBeGreaterThan(snap.version);
  });
});

describe('buildConfig', () => {
  it('works with no instance file at all', () => {
    const r = buildConfig(registry(), {});
    expect(r.issues).toEqual([]);
    expect(getAt(r.config, 'storage.dsn')).toBe('sqlite:./data/agento.db');
  });
});

describe('open objects', () => {
  it('does not report extra keys of an object declared open', () => {
    const r = new SchemaRegistry();
    r.section('things', z.array(z.looseObject({ id: z.string() })).default([]));
    r.section('fixed', z.object({ a: z.number().default(1) }).prefault({}));
    expect(r.unknownKeys({ things: [{ id: 'x', tools: { modes: ['r'] } }], fixed: { b: 2 } })).toEqual([{ path: 'fixed.b', suggestion: 'a' }]);
  });
});

describe('open objects', () => {
  it('lets keys inside a loose object inherit the section metadata instead of counting as unknown', async () => {
    const { z } = await import('zod');
    const { SchemaRegistry: R, meta: m } = await import('../src/index.ts');
    const r = new R();
    r.section('agents', z.object({ catalog: z.array(z.looseObject({ id: z.string() })).default([]) }).prefault({}).meta(m({ impact: 'next_turn' })));
    r.section('extra', z.record(z.string(), z.unknown()).default({}).meta(m({ impact: 'live' })));
    expect(r.metaFor('agents.catalog[a].instruction')).toMatchObject({ known: true, impact: 'next_turn' });
    expect(r.metaFor('agents.catalog[a].budget.maxSteps')).toMatchObject({ known: true, impact: 'next_turn' });
    expect(r.metaFor('extra.anything.deep')).toMatchObject({ known: true, impact: 'live' });
    expect(r.metaFor('agents.nope')).toMatchObject({ known: false, impact: 'restart' });
  });
});

describe('config file features (#24)', () => {
  const build = (text: string, files: Record<string, string> = {}) =>
    buildConfig(registry(), { instance: { text, source: '/srv/agento/agento.yaml' }, readFile: (p) => files[p], env: {} });

  it('merges include fragments under the file, which wins; a missing fragment is an error', () => {
    const r = build('include: [shared/server.yaml, missing.yaml]\nserver:\n  port: 9000\n', {
      '/srv/agento/shared/server.yaml': 'server:\n  port: 8000\n  host: 0.0.0.0\ninclude: [deeper.yaml]\n',
    });
    expect(r.config).toMatchObject({ server: { port: 9000, host: '0.0.0.0' } });
    expect(r.provenance.get('server.host')).toBe('file');
    expect(r.issues.find((i) => i.message.includes("'missing.yaml' could not be read"))?.severity).toBe('error');
    expect(r.issues.some((i) => i.message.includes('includes further files'))).toBe(true);
  });

  it('reports an unknown format version and applies a known migration', () => {
    expect(build('apiVersion: agento/v9\n').issues.find((i) => i.path === 'apiVersion')).toMatchObject({ severity: 'error', message: expect.stringContaining("'agento/v9' is not known") });
    CONFIG_MIGRATIONS['agento/v0'] = (d) => ({ ...d, server: { port: Number((d.listen as { port: number }).port) } });
    try {
      const r = build('apiVersion: agento/v0\nlisten:\n  port: 7000\n');
      expect(r.config).toMatchObject({ server: { port: 7000 }, apiVersion: 'agento/v1' });
      expect(r.issues.find((i) => i.path === 'apiVersion')?.severity).toBe('info');
    } finally {
      delete CONFIG_MIGRATIONS['agento/v0'];
    }
  });

  it('checks references across sections', () => {
    const reg = registry();
    reg.crossRef('test', (c) => ((c.server as { port: number }).port === 1 ? [{ path: 'server.port', message: 'port 1 is reserved' }] : []));
    const r = buildConfig(reg, { instance: { text: 'server:\n  port: 1\n', source: 'agento.yaml' }, env: {} });
    expect(r.issues).toContainEqual({ severity: 'warning', path: 'server.port', message: 'port 1 is reserved', rule: 'test' });
  });

  it('writes a reference that is itself a valid config with no problems', () => {
    const text = referenceYaml(registry().jsonSchemas());
    expect(text).toContain('# config.reference.yaml');
    const r = build(text);
    expect(r.issues.filter((i) => i.severity !== 'info')).toEqual([]);
  });
});

// P8-04 (fixer g5): fail-closed loading, issue positions, overlay pruning, purity.
describe('config loading fails closed and explains itself', () => {
  // A default-on surface with security-marked settings, like the shell tools.
  function shellRegistry(): SchemaRegistry {
    const r = registry();
    r.section('command_tools', z.object({
      enabled: z.boolean().default(true),
      env_mode: z.enum(['scoped', 'inherit']).default('scoped').meta(meta({ security: true })),
      timeout_ms: z.number().default(1000),
    }).prefault({}));
    r.section('notes', z.object({ color: z.string().default('blue'), size: z.number().default(1) }).prefault({}));
    return r;
  }
  const load = (text: string, reg = shellRegistry()) => buildConfig(reg, { instance: { text, source: 'agento.yaml' }, env: {} });

  // spec 02 D-14, 03 D13, ISS-071
  it('a quoted "false" is reported and never read as true, even for a default-on switch', () => {
    for (const text of ['command_tools:\n  enabled: "false"\n', 'command_tools:\n  enabled: "no"\n', 'command_tools:\n  enabled: 0\n']) {
      const r = load(text);
      expect(getAt(r.config, 'command_tools.enabled')).toBe(false);
      expect(r.issues.find((i) => i.path === 'command_tools.enabled')).toMatchObject({ severity: 'error', line: 2, message: expect.stringContaining('command_tools is turned off') });
    }
    // Real booleans are untouched; env values parse only literal true/false.
    expect(getAt(load('command_tools:\n  enabled: true\n').config, 'command_tools.enabled')).toBe(true);
    const env = buildConfig(shellRegistry(), { env: { AGENTO__COMMAND_TOOLS__ENABLED: 'False' } });
    expect(getAt(env.config, 'command_tools.enabled')).toBe(false);
  });

  // ISS-070
  it('a misspelled key beside an enabled switch turns that surface off, and a near miss of a security key is an error', () => {
    const typo = load('command_tools:\n  enabeld: false\n');
    expect(getAt(typo.config, 'command_tools.enabled')).toBe(false);
    expect(typo.issues.find((i) => i.path === 'command_tools.enabeld')).toMatchObject({
      severity: 'error', message: "unknown setting — did you mean 'enabled'? command_tools is turned off until this is fixed", fix: "rename it to 'enabled', or remove it",
    });
    // Even an unrelated stray key fails closed: the operator must fix the section to turn it on.
    expect(getAt(load('command_tools:\n  enabled: true\n  timeot_ms: 5\n').config, 'command_tools.enabled')).toBe(false);

    const security = load('server:\n  hots: 0.0.0.0\n');
    expect(security.issues.find((i) => i.path === 'server.hots')).toMatchObject({ severity: 'error', message: expect.stringContaining('host keeps its default') });
    expect(getAt(security.config, 'server.host')).toBe('127.0.0.1');

    // Elsewhere a typo stays a warning and changes nothing.
    const plain = load('notes:\n  colr: red\n');
    expect(plain.issues.find((i) => i.path === 'notes.colr')?.severity).toBe('warning');
    expect(getAt(plain.config, 'notes.color')).toBe('blue');
  });

  // ISS-072
  it('every issue from the file has a line, a column and a fix', () => {
    const r = load('server:\n  port: "x"\n  prot: 1\nprofile: nope\n');
    expect(r.issues.find((i) => i.path === 'server.port')).toMatchObject({ line: 2, column: 3, fix: expect.stringContaining('agento config explain server.port') });
    expect(r.issues.find((i) => i.path === 'server.prot')).toMatchObject({ line: 3, column: 3, fix: "rename it to 'port', or remove it" });
    expect(r.issues.find((i) => i.path === 'profile')?.fix).toContain('built-in profile');
    const broken = load('server:\n  port: [1,\n');
    expect(broken.issues[0]).toMatchObject({ severity: 'error', line: expect.any(Number), column: expect.any(Number), fix: expect.stringContaining('YAML syntax') });
  });

  // ISS-072: no section breaks the load whatever wrong shape it is given.
  it('every section given null, a list, a string, a number or an empty map loads with issues, never a throw', () => {
    const reg = shellRegistry();
    for (const key of reg.keys()) {
      for (const bad of [null, [], 'x', 42, {}]) {
        const text = `${key}: ${JSON.stringify(bad)}\n`;
        let r: ReturnType<typeof buildConfig> | undefined;
        expect(() => (r = load(text, reg))).not.toThrow();
        expect(r?.config).toBeDefined();
        expect(r?.issues.some((i) => i.message === 'config could not be validated; running on defaults')).toBe(false);
      }
    }
  });

  // spec 02 D-17
  it('a runtime change the file overrode is deleted from the store, object values included', () => {
    const store = new MemoryOverlayStore();
    const { svc, state } = service('channels:\n  telegram:\n    allowed_users: [a]\n', {}, store);
    svc.patch([{ path: 'channels.telegram', value: { enabled: true, allowed_users: ['b'] } }], operator);
    expect(store.list()[0]?.baseline).toEqual({ allowed_users: ['a'] });
    svc.reload();
    expect(store.list()).toHaveLength(1);
    state.yaml = 'channels:\n  telegram:\n    allowed_users: [c]\n';
    svc.reload();
    expect(store.list()).toEqual([]);
    expect(svc.get('channels.telegram.allowed_users')).toEqual(['c']);
    expect(svc.issues().filter((i) => i.path === 'channels.telegram')).toMatchObject([{ severity: 'info', message: expect.stringContaining('not used') }]);
    // Reported once: the next load has nothing left to drop.
    svc.reload();
    expect(svc.issues().some((i) => i.path === 'channels.telegram')).toBe(false);
  });

  describe('copies of an agent that share the store', () => {
    /** One store per copy, as the database one: what the others wrote shows after `refresh`. */
    const copies = () => {
      const common = new MemoryOverlayStore();
      return () => {
        const own = new MemoryOverlayStore(common.list());
        return {
          list: () => own.list(),
          put: (e: OverlayEntry) => { own.put(e); common.put(e); },
          delete: (p: string) => { common.delete(p); return own.delete(p); },
          clear: () => { own.clear(); common.clear(); },
          refresh: async () => {
            if (JSON.stringify(own.list()) === JSON.stringify(common.list())) return false;
            own.clear();
            for (const e of common.list()) own.put(e);
            return true;
          },
        };
      };
    };

    it('a change and its removal reach the others, and subscribers there hear of it', async () => {
      const store = copies();
      const a = service('logging: {level: info}\n', {}, store()).svc;
      const b = service('logging: {level: info}\n', {}, store()).svc;
      const heard: unknown[] = [];
      b.subscribe('logging.level', (c) => heard.push(c[0]?.after));
      expect(await b.sync()).toBeUndefined();
      a.patch([{ path: 'logging.level', value: 'debug' }], operator);
      expect(b.get('logging.level')).toBe('info');
      expect(await b.sync()).toEqual({ changed: ['logging.level'], pendingRestart: [], skipped: [] });
      expect(b.get('logging.level')).toBe('debug');
      a.reset();
      await b.sync();
      expect([b.get('logging.level'), heard]).toEqual(['info', ['debug', 'info']]);
    });

    it('a copy whose own file says something else keeps its value, says so once, and takes the change from nobody', async () => {
      const store = copies();
      const a = service('logging: {level: info}\n', {}, store()).svc;
      const b = service('logging: {level: warn}\n', {}, store()).svc;
      a.patch([{ path: 'logging.level', value: 'debug' }, { path: 'logging.format', value: 'json' }], operator);
      expect(await b.sync()).toMatchObject({ skipped: ['logging.level'] });
      expect(b.get('logging.level')).toBe('warn');
      b.reload();
      b.patch([{ path: 'logging.levels', value: { http: 'debug' } }], operator);
      expect(await a.sync()).toMatchObject({ skipped: [] });
      expect([a.get('logging.level'), a.get('logging.levels')]).toEqual(['debug', { http: 'debug' }]);
    });

    it('following the others does not read the files again', async () => {
      const store = copies();
      const a = service('logging: {level: info}\n', {}, store()).svc;
      const { svc: b, state } = service('logging: {level: info}\nagent: {name: one}\n', {}, store());
      state.yaml = 'logging: {level: info}\nlocks: ["**"]\n';
      a.patch([{ path: 'logging.level', value: 'debug' }], operator);
      await b.sync();
      expect([b.get('logging.level'), b.locks()]).toEqual(['debug', []]);
    });

    it('only an agent that starts to run deletes what its file has overridden, not a command that looks', async () => {
      const store = copies();
      const a = service('logging: {level: info}\n', {}, store()).svc;
      a.patch([{ path: 'logging.level', value: 'debug' }], operator);
      const look = service('logging: {level: warn}\n', {}, store()).svc;
      expect(look.get('logging.level')).toBe('warn');
      await a.sync();
      expect(a.get('logging.level')).toBe('debug');
      look.dropOverridden();
      await a.sync();
      expect(a.get('logging.level')).toBe('info');
    });
  });

  // spec 02 D-21
  it('loading bad YAML prints nothing', () => {
    const out = vi.spyOn(process.stdout, 'write');
    const err = vi.spyOn(process.stderr, 'write');
    const log = vi.spyOn(console, 'log');
    const warn = vi.spyOn(console, 'warn');
    try {
      const r = load('server: [unclosed\n  prot: : :\n');
      expect(r.issues.length).toBeGreaterThan(0);
      for (const spy of [out, err, log, warn]) expect(spy).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  });

  // spec 03 D7: defaults live only in the schema, and the generated reference shows exactly them.
  it('the values of an empty config are the defaults the generated reference lists', () => {
    const reg = shellRegistry();
    const reference = parseYamlText(referenceYaml(reg.jsonSchemas())) as Record<string, unknown>;
    expect(buildConfig(reg, {}).config).toEqual(reference);
  });

  // spec 03 D11
  it('loading leaves secrets where they are; a plain-text secret in the file is a warning', () => {
    const memory = new MemorySecretStore();
    const store = new MemoryOverlayStore();
    const sources = (): Omit<LoadInput, 'overlay'> => ({ instance: { text: 'models:\n  - id: p\n    provider: x\n    model: m\n    api_key: sk-literal-123\n', source: 'agento.yaml' }, env: {} });
    const svc = new ConfigService({ registry: registry(), store, sources, secrets: new SecretResolver([memory]) });
    svc.reload();
    expect(memory.list()).toEqual([]);
    expect(store.list()).toEqual([]);
    expect(svc.get('models[p].api_key')).toBe('sk-literal-123');
    expect(svc.issues().find((i) => i.path === 'models[p].api_key')).toMatchObject({
      severity: 'warning', line: 5, fix: expect.stringContaining('agento secrets set MODELS_P_API_KEY'),
    });
    expect(svc.issues().find((i) => i.path === 'models[p].api_key')?.message).not.toContain('sk-literal-123');
  });

  // ISS-077
  it('two listeners on one port are an error', () => {
    const r = load('server:\n  port: 15000\n  public:\n    enabled: true\n    port: 15000\n');
    const clash = (i: { path?: string; message: string }) => i.path === 'server.public.enabled' && i.message.includes('the same as server.port');
    expect(r.issues).toContainEqual(expect.objectContaining({ severity: 'error', path: 'server.public.enabled' }));
    expect(r.config.server).toMatchObject({ public: { enabled: false } });
    // A real boolean: no hint about quotes.
    const issue = r.issues.find(clash);
    expect(issue?.message).not.toContain('without quotes');
    expect(issue?.fix).toBe('fix what the message names, or set server.public.enabled: false');
    expect(load('server:\n  port: 15000\n  public:\n    port: 15000\n').issues.some(clash)).toBe(false);
    expect(load('server:\n  host: 127.0.0.1\n  port: 15000\n  public:\n    enabled: true\n    host: 10.0.0.2\n    port: 15000\n').issues.some(clash)).toBe(false);
  });

  // ISS-081
  // TST-0039
  it('names where the settings come from', () => {
    const { svc } = service('profile: eu\nagent:\n  name: base\n', { AGENTO__LOGGING__LEVEL: 'debug' });
    svc.patch([{ path: 'agent.name', value: 'renamed' }], operator);
    expect(svc.describeSources()).toBe('agento.yaml (+ profile eu, + 1 from environment, + 1 runtime change)');
    const bare = new ConfigService({ registry: registry(), store: new MemoryOverlayStore(), sources: () => ({ env: {} }) });
    expect(bare.describeSources()).toBe('no agento.yaml (defaults)');
  });

  // ISS-076
  it('describes a whole agento.yaml as one JSON Schema 2020-12 document', () => {
    const schema = shellRegistry().jsonSchema();
    expect(schema).toMatchObject({ $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', additionalProperties: false });
    expect(Object.keys(schema.properties as object)).toEqual(expect.arrayContaining(['server', 'command_tools', 'models']));
  });
});
