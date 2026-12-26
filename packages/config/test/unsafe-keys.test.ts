/** `__proto__` in config paths and data (#100). */
import { afterEach, describe, expect, it } from 'vitest';
import { deepMerge, deleteAt, getAt, parseYaml, setAt } from '../src/index.ts';

afterEach(() => {
  // A regression must not leak into other tests.
  for (const k of Object.keys(Object.prototype)) Reflect.deleteProperty(Object.prototype, k);
});
const shared = () => Object.keys(Object.prototype);

describe('config paths and prototypes', () => {
  it('setAt and deleteAt never write through __proto__, at any depth', () => {
    const root = { server: { port: 1 } };
    for (const path of ['__proto__.x', 'server.__proto__.x', 'server.__proto__', 'a.b.__proto__.c']) expect(setAt(root, path, 'v'), path).toBe(false);
    expect(deleteAt(root, 'server.__proto__.toString')).toBe(false);
    expect(shared()).toEqual([]);
    expect(root).toEqual({ server: { port: 1 } });
  });

  it('reads own keys only, and a key named like a member can still be set as data', () => {
    expect(getAt({ server: {} }, 'server.constructor')).toBeUndefined();
    const root: Record<string, unknown> = { env: {} };
    expect(setAt(root, 'env.constructor', 'x')).toBe(true);
    expect(setAt(root, 'env.toString.deep', 'y')).toBe(true);
    expect(getAt(root, 'env.constructor')).toBe('x');
    expect(getAt(root, 'env.toString.deep')).toBe('y');
    expect(shared()).toEqual([]);
  });

  it('YAML and merges drop it, and the file says so', () => {
    const parsed = parseYaml('server:\n  __proto__: {port: 1}\n  port: 2\n', 'agento.yaml');
    expect(parsed.issues).toContainEqual(expect.objectContaining({ severity: 'error', message: expect.stringContaining('__proto__') }));
    const server = parsed.data.server as Record<string, unknown>;
    expect(Object.getPrototypeOf(server)).toBe(Object.prototype);
    expect(server).toEqual({ port: 2 });
    const merged = deepMerge({ a: {} }, { a: JSON.parse('{"__proto__": {"x": 1}, "constructor": 2}') as unknown }) as { a: Record<string, unknown> };
    expect(merged.a.x).toBeUndefined();
    expect(merged.a.constructor).toBe(2);
    expect(shared()).toEqual([]);
  });
});
