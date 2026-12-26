/** Settings from the environment, changes and their notices, as the Python suite pinned them (spec 16 §3.02). */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ConfigService, MemoryOverlayStore, SchemaRegistry, buildConfig, envLayer, meta, registerCoreSchema, secretRef } from '../src/index.ts';
import type { Actor, LoadInput } from '../src/index.ts';

function registry(): SchemaRegistry {
  const r = new SchemaRegistry();
  registerCoreSchema(r);
  r.section('models', z.array(z.object({ id: z.string(), model: z.string().default('m'), ratio: z.number().default(1), api_key: secretRef() })).default([]).meta(meta({ impact: 'next_turn' })));
  r.section('clients', z.array(z.object({ id: z.string(), env: z.record(z.string(), z.string()).default({}).meta(meta({ secretKeys: true })) })).default([]).meta(meta({ impact: 'live' })));
  r.section('positions', z.record(z.string(), z.string()).default({}).meta(meta({ impact: 'live' })));
  r.section('bot', z.object({ enabled: z.boolean().default(false), users: z.array(z.string()).default([]), limits: z.object({ a: z.number().default(1), b: z.number().default(2) }).prefault({}) }).prefault({}).meta(meta({ impact: 'live' })));
  return r;
}
const operator: Actor = { kind: 'operator', id: 'op', via: 'api' };
const FILE = 'models:\n  - { id: main, model: a }\nclients:\n  - { id: gh, env: { Existing_Name: "1" } }\n';
const load = (env: Record<string, string>, text = FILE) => {
  const { config, issues } = buildConfig(registry(), { instance: { text, source: 'agento.yaml' }, env, readFile: (p) => (p === '/run/key' ? '0042\n' : undefined), profile: (name) => (name === 'server_bot' ? { text: 'bot: { enabled: true }\nlocks: ["bot.**"]\n', source: 'server_bot' } : undefined) });
  return { config: config as unknown as { models: { id: string; model: string; ratio: number; api_key?: string }[]; clients: { env: Record<string, string> }[]; positions: Record<string, string>; bot: { enabled: boolean; users: string[]; limits: { a: number; b: number } }; server: { port: number } }, issues };
};

describe('settings from the environment', () => {
  // TST-0028 TST-0030
  it('takes a value as the type of its setting: numbers and switches where they belong, text everywhere else', () => {
    const { config, issues } = load({
      AGENTO__BOT__ENABLED: 'true', AGENTO__BOT__USERS: '[1234, 2345, "x"]', AGENTO__MODELS__main__RATIO: '2.5',
      AGENTO__MODELS__main__MODEL: '4711', AGENTO__MODELS__main__API_KEY_FILE: '/run/key', AGENTO__POSITIONS__AGENT: 'no',
    });
    expect(issues).toEqual([]);
    expect(config.bot).toMatchObject({ enabled: true, users: ['1234', '2345', 'x'] });
    expect(config.models).toEqual([{ id: 'main', model: '4711', ratio: 2.5, api_key: '0042' }]);
    expect(config.positions).toEqual({ agent: 'no' });
    expect(load({ AGENTO__MODELS__main__MODEL: '0123' }).config.models[0]?.model).toBe('0123');
    expect(load({ AGENTO__MODELS__main__MODEL: 'true' }).config.models[0]?.model).toBe('true');
  });

  // TST-0029 TST-0031 TST-0038
  it('creates what the file does not have, a list entry included, and leaves its input and other variables alone', () => {
    const file = { bot: { users: ['a'] } };
    const { data } = envLayer({ AGENTO__BOT__LIMITS__A: '5', AGENTO_ADMIN_TOKEN: 'x', PATH: '/bin' }, file, () => undefined, registry());
    expect(data).toEqual({ bot: { limits: { a: 5 } } });
    expect(file).toEqual({ bot: { users: ['a'] } });
    expect(load({ AGENTO__MODELS__new__MODEL: 'b' }, '').config.models).toMatchObject([{ id: 'new', model: 'b' }]);
  });

  // TST-0033
  it('explains a list entry given by its place, and a list of plain values given by parts', () => {
    const byPlace = load({ AGENTO__MODELS__5__MODEL: 'b' });
    expect(byPlace.config.models).toHaveLength(1);
    expect(byPlace.issues).toEqual([expect.objectContaining({ severity: 'warning', source: 'env:AGENTO__MODELS__5__MODEL', message: expect.stringContaining("named by their id, not by their place: there is no entry '5' in models") as string })]);
    expect(load({ AGENTO__BOT__USERS__0: 'b' }).issues[0]?.message).toContain('give all of it as JSON');
  });

  // TST-0034
  it('names the variable that is misspelt or has a wrong value', () => {
    expect(load({ AGENTO__MODLES__main__MODEL: 'b' }).issues[0]).toMatchObject({ source: 'env:AGENTO__MODLES__main__MODEL', message: expect.stringContaining("did you mean 'models'?") as string });
    const wrong = load({ AGENTO__SERVER__PORT: 'abc' });
    expect(wrong.issues[0]).toMatchObject({ path: 'server.port', source: 'env:AGENTO__SERVER__PORT' });
    expect(wrong.config.server.port).toBe(14014);
  });

  // TST-0035
  it("keeps the case of another program's variables, and finds one that is there in any case", () => {
    const { config } = load({ AGENTO__CLIENTS__GH__ENV__NEW_TOKEN: 'n', AGENTO__CLIENTS__gh__ENV__EXISTING_NAME: 'e' });
    expect(config.clients).toEqual([{ id: 'gh', env: { Existing_Name: 'e', NEW_TOKEN: 'n' } }]);
    expect(load({ AGENTO__POSITIONS__myOwn: 'x', AGENTO__POSITIONS__AGENT: 'y' }).config.positions).toEqual({ myOwn: 'x', agent: 'y' });
  });

  // TST-0036
  it('chooses the profile, which then applies in full; an unknown one is named', () => {
    const { config, issues } = load({ AGENTO__PROFILE: 'server_bot' });
    expect(issues).toEqual([]);
    expect(config.bot.enabled).toBe(true);
    expect((config as unknown as { locks: string[] }).locks).toEqual(['bot.**']);
    expect(load({ AGENTO__PROFILE: 'nope' }, 'profile: server_bot\n').issues[0]).toMatchObject({ message: "unknown profile 'nope'; ignored", source: 'env:AGENTO__PROFILE' });
  });

  // TST-0037
  it('one setting wins over its whole section, whichever variable comes first', () => {
    const section = { AGENTO__BOT__LIMITS: '{"a": 10, "b": 20}' };
    const one = { AGENTO__BOT__LIMITS__A: '11' };
    for (const env of [{ ...section, ...one }, { ...one, ...section }]) expect(load(env).config.bot.limits).toEqual({ a: 11, b: 20 });
    expect(load({ AGENTO__MODELS__x__MODEL: 'z', AGENTO__MODELS: '[{"id":"x","model":"y","ratio":3}]' }, '').config.models).toEqual([{ id: 'x', model: 'z', ratio: 3 }]);
  });

  // TST-0040 TST-0041 TST-0042
  it('a change made while running wins over the environment until the variable itself changes', () => {
    const store = new MemoryOverlayStore();
    const start = (env: Record<string, string>) => new ConfigService({ registry: registry(), store, sources: (): Omit<LoadInput, 'overlay'> => ({ instance: { text: 'bot: { limits: { a: 3 } }\n', source: 'agento.yaml' }, env }) });
    expect(start({}).get('bot.limits.a')).toBe(3);
    const first = start({ AGENTO__BOT__LIMITS__A: '5' });
    expect(first.get('bot.limits.a')).toBe(5);
    first.patch([{ path: 'bot.limits.a', value: 7 }], operator);
    expect(start({ AGENTO__BOT__LIMITS__A: '5' }).get('bot.limits.a')).toBe(7);
    expect(start({ AGENTO__BOT__LIMITS__A: '6' }).get('bot.limits.a')).toBe(6);
  });

  // TST-0026
  it('the log level: a variable wins over the default, and a level that does not exist leaves the default', () => {
    const level = (env: Record<string, string>) => (load(env).config as unknown as { logging: { level: string } }).logging.level;
    expect([level({}), level({ AGENTO__LOGGING__LEVEL: 'debug' }), level({ AGENTO__LOGGING__LEVEL: 'loudest' })]).toEqual(['info', 'debug', 'info']);
  });
});

describe('changes while running', () => {
  const service = () => new ConfigService({ registry: registry(), store: new MemoryOverlayStore(), sources: () => ({ instance: { text: FILE, source: 'agento.yaml' }, env: {} }) });

  // TST-0045 TST-0046 TST-0047 TST-0048 TST-0049 TST-0050 TST-0052 TST-0053
  it('every listener of a section hears one change once; a failing one, or none, does not matter', () => {
    const svc = service();
    expect(svc.patch([{ path: 'bot.enabled', value: true }], operator).rejected).toEqual([]); // nobody listens yet
    const heard: Record<string, unknown[]> = { a: [], b: [], other: [] };
    svc.subscribe('bot', () => { throw new Error('a listener that fails'); });
    svc.subscribe('bot', (c) => heard.a?.push(c));
    const stop = svc.subscribe('bot', (c) => heard.b?.push(c));
    svc.subscribe('models', (c) => heard.other?.push(c));
    const result = svc.patch([{ path: 'bot.enabled', value: false }], operator);
    expect(result).toMatchObject({ applied: [{ path: 'bot.enabled', impact: 'live' }], rejected: [] });
    expect(svc.get('bot.enabled')).toBe(false);
    expect(heard).toEqual({ a: [[{ path: 'bot.enabled', before: true, after: false }]], b: [[{ path: 'bot.enabled', before: true, after: false }]], other: [] });
    stop();
    svc.patch([{ path: 'bot.enabled', value: true }], operator);
    expect([heard.a?.length, heard.b?.length]).toEqual([2, 1]);
    svc.patch([{ path: 'bot.enabled', value: true }], operator); // nothing changes, nobody hears
    expect(heard.a).toHaveLength(2);
  });

  // TST-0057 TST-0058
  it('a setting fixed at start is refused as a secret reference and inside its section, and nothing is stored', () => {
    const store = new MemoryOverlayStore();
    const svc = new ConfigService({ registry: registry(), store, sources: () => ({ env: {} }) });
    expect(svc.patch([{ path: 'storage.dsn', value: '${secret:DSN}' }], operator).rejected[0]?.reason).toContain('cannot be changed at runtime');
    expect(svc.patch([{ path: 'storage', value: { dsn: 'sqlite:./other.db' } }], operator).rejected[0]?.reason).toContain('cannot be changed at runtime');
    expect(store.list()).toEqual([]);
  });
});
