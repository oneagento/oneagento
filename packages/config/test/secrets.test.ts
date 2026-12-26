import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  ConfigService, EnvSecretStore, FileSecretStore, MemoryOverlayStore, MemorySecretStore, Redactor, SchemaRegistry, SecretResolver,
  registerCoreSchema, secretName, secretNameForPath, secretRef,
} from '../src/index.ts';

describe('secret references', () => {
  it('recognises references and derives names from paths', () => {
    expect(secretName('${secret:OPENAI_API_KEY}')).toBe('OPENAI_API_KEY');
    expect(secretName('sk-literal')).toBeUndefined();
    expect(secretNameForPath('models[gpt-4.1].api_key')).toBe('MODELS_GPT_4_1_API_KEY');
  });
});

describe('SecretResolver', () => {
  it('consults stores in order and reports unresolved references without throwing', () => {
    const env = new EnvSecretStore({ A: 'from-env', B_FILE: '/run/secrets/b' }, (p) => (p === '/run/secrets/b' ? 'from-file\n' : undefined));
    const resolver = new SecretResolver([env, new MemorySecretStore({ A: 'shadowed', C: 'from-memory' })]);
    expect(resolver.resolve('${secret:A}')).toEqual({ ok: true, value: 'from-env' });
    expect(resolver.resolve('${secret:B}')).toEqual({ ok: true, value: 'from-file' });
    expect(resolver.resolve('${secret:C}')).toEqual({ ok: true, value: 'from-memory' });
    expect(resolver.resolve('${secret:NOPE}')).toEqual({ ok: false, name: 'NOPE' });
    expect(resolver.resolve('plain')).toEqual({ ok: true, value: 'plain' });
    expect(resolver.resolve('')).toBeUndefined();
  });

  it('lists unresolved references in a config tree by path', () => {
    const resolver = new SecretResolver([new MemorySecretStore({ HAVE: 'x' })]);
    const missing = resolver.missing({ models: [{ id: 'a', api_key: '${secret:HAVE}' }, { id: 'b', api_key: '${secret:MISSING}' }] });
    expect(missing).toEqual([{ path: 'models[b].api_key', name: 'MISSING' }]);
  });

  it('each registry entry can hold its own key for the same provider', () => {
    const resolver = new SecretResolver([new MemorySecretStore()]);
    const a = resolver.store(secretNameForPath('models[a].api_key'), 'key-a');
    const b = resolver.store(secretNameForPath('models[b].api_key'), 'key-b');
    expect(resolver.resolve(a)).toEqual({ ok: true, value: 'key-a' });
    expect(resolver.resolve(b)).toEqual({ ok: true, value: 'key-b' });
  });
});

describe('FileSecretStore', () => {
  it('round-trips awkward values and keeps the file private', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'agento-secrets-')), 'state', 'secrets.env');
    const store = new FileSecretStore(path);
    store.set('TOKEN', 'a "quoted" value\nwith newline and \\ slash');
    store.set('OTHER', 'x');
    expect(new FileSecretStore(path).get('TOKEN')).toBe('a "quoted" value\nwith newline and \\ slash');
    expect(store.list()).toEqual(['TOKEN', 'OTHER']);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(store.delete('OTHER')).toBe(true);
    expect(readFileSync(path, 'utf8')).not.toContain('OTHER');
  });
});

describe('ConfigService with secrets', () => {
  it('moves a literal secret into the store and keeps only a reference in config', () => {
    const registry = new SchemaRegistry();
    registerCoreSchema(registry);
    registry.section('models', z.array(z.object({ id: z.string(), api_key: secretRef() })).default([]).meta({ impact: 'next_turn' }));
    const secretStore = new MemorySecretStore();
    const overlay = new MemoryOverlayStore();
    const svc = new ConfigService({
      registry, store: overlay, secrets: new SecretResolver([secretStore]),
      sources: () => ({ instance: { text: 'models:\n  - id: primary\n', source: 'agento.yaml' } }),
    });
    const result = svc.patch([{ path: 'models[primary].api_key', value: 'sk-live-123456' }], { kind: 'operator', id: 'op' });
    expect(result.applied).toHaveLength(1);
    expect(svc.get('models[primary].api_key')).toBe('${secret:MODELS_PRIMARY_API_KEY}');
    expect(secretStore.get('MODELS_PRIMARY_API_KEY')).toBe('sk-live-123456');
    expect(JSON.stringify(overlay.list())).not.toContain('sk-live-123456');
  });
});

describe('Redactor', () => {
  it('masks known secrets in text and nested data, longest first', () => {
    const r = new Redactor();
    r.add('sk-abcdef', 'sk-abcdef-extended', 'abc', undefined);
    expect(r.text('key sk-abcdef-extended and sk-abcdef; abc stays')).toBe('key *** and ***; abc stays');
    expect(r.deep({ args: ['curl -H sk-abcdef'], n: 1 })).toEqual({ args: ['curl -H ***'], n: 1 });
  });
});

describe('embedded secret references', () => {
  it('replaces references inside a longer string and reports missing ones', async () => {
    const { SecretResolver: R, MemorySecretStore: M, secretNamesIn } = await import('../src/index.ts');
    const r = new R([new M({ TOKEN: 'abc123456' })]);
    expect(r.interpolate('Bearer ${secret:TOKEN}')).toEqual({ value: 'Bearer abc123456', missing: [] });
    expect(r.interpolate('${secret:TOKEN}:${secret:NOPE}')).toEqual({ value: 'abc123456:', missing: ['NOPE'] });
    expect(secretNamesIn('a ${secret:X} b ${secret:Y}')).toEqual(['X', 'Y']);
    expect(r.referenced({ h: { auth: 'Bearer ${secret:TOKEN}' } })).toEqual(['abc123456']);
    expect(r.missing({ h: ['x ${secret:NOPE}'] })).toEqual([{ path: 'h[0]', name: 'NOPE' }]);
  });
});

// spec 02 D-22: lookups do not re-read the file each time; a change on disk is still seen.
describe('FileSecretStore cache', () => {
  it('parses the file once until its mtime or size changes', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'agento-secrets-')), 'secrets.env');
    const mtime = new Date(Math.floor(Date.now() / 1000) * 1000 - 60_000);
    writeFileSync(path, 'A="one"\n');
    utimesSync(path, mtime, mtime);
    const store = new FileSecretStore(path);
    expect(store.get('A')).toBe('one');
    // Same size and mtime: the cached parse answers (proves no re-read per lookup).
    writeFileSync(path, 'A="two"\n');
    utimesSync(path, mtime, mtime);
    expect(store.get('A')).toBe('one');
    // A newer mtime (an edit by hand) is picked up on the next lookup.
    utimesSync(path, new Date(mtime.getTime() + 5000), new Date(mtime.getTime() + 5000));
    expect(store.get('A')).toBe('two');
    // Its own writes are seen at once, and deleting the file empties it.
    store.set('B', 'three');
    expect(store.list().sort()).toEqual(['A', 'B']);
    expect(new SecretResolver([store]).lookup('B')).toBe('three');
    rmSync(path);
    expect(store.get('A')).toBeUndefined();
  });
});
