import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { SchemaRegistry, meta, validateLenient } from '../src/index.ts';

const registry = (atomic: boolean) => {
  const r = new SchemaRegistry();
  const item = z.object({ id: z.string(), n: z.number(), m: z.number().default(0), sub: z.array(z.number()).default([]) });
  r.section('s', z.object({ list: z.array(atomic ? item.meta(meta({ atomic: true })) : item).default([]) }).prefault({}), 'test');
  return r;
};
const ids = (atomic: boolean, list: unknown[]) => {
  const { value, issues } = validateLenient(registry(atomic), { s: { list } });
  return { left: (value.s as { list: { id: string }[] }).list.map((i) => i.id), paths: [...new Set(issues.map((i) => i.path))] };
};
const good = (id: string) => ({ id, n: 1 });

describe('several mistakes in one list', () => {
  it('leave out the broken entries and only those', () => {
    const list = [{ id: 'a', n: 'x' }, { id: 'b', n: 'x' }, good('c'), good('d'), { id: 'e', n: 'x' }, good('f')];
    expect(ids(true, list)).toEqual({ left: ['c', 'd', 'f'], paths: ['s.list[a].n', 's.list[b].n', 's.list[e].n'] });
  });

  it('count one entry with two mistakes once', () => {
    expect(ids(true, [{ id: 'a', n: 'x', m: 'y' }, good('b'), good('c')]).left).toEqual(['b', 'c']);
    // Without a value to take away, the whole entry goes; twice the same entry, not its neighbour.
    expect(ids(false, [{ id: 'a' }, { id: 'b' }, good('c'), good('d')]).left).toEqual(['c', 'd']);
    expect(ids(false, [{ m: 1 }, good('b'), good('c')]).left).toEqual(['b', 'c']);
  });

  it('take wrong values out of the right places', () => {
    const { value } = validateLenient(registry(false), { s: { list: [{ ...good('a'), sub: ['x', 1, 'y', 2] }, { ...good('b'), m: 'x' }, { ...good('c'), sub: [3, 'z'] }] } });
    expect((value.s as { list: unknown }).list).toEqual([{ id: 'a', n: 1, m: 0, sub: [1, 2] }, { id: 'b', n: 1, m: 0, sub: [] }, { id: 'c', n: 1, m: 0, sub: [3] }]);
  });
});
