import { describe, expect, it } from 'vitest';
import { Operations } from '../src/operations.ts';

describe('operations (#21)', () => {
  it('records progress and the end, ignores changes after it, and forgets finished ones after the TTL', () => {
    const at = { now: 1000 };
    const ops = new Operations({ now: () => at.now, ttlMs: 60_000 });
    const a = ops.start({ kind: 'k', title: 'A', ownerUserId: 'u1' });
    const b = ops.start({ kind: 'k', title: 'B', ownerUserId: 'u2' });
    ops.update(a.id, { progress: 0.5, detail: 'half way' });
    expect(ops.get(a.id)).toMatchObject({ status: 'running', progress: 0.5, detail: 'half way' });
    ops.succeed(a.id, { n: 1 });
    ops.fail(a.id, 'too late');
    expect(ops.get(a.id)).toMatchObject({ status: 'succeeded', progress: 1, result: { n: 1 } });
    expect(ops.list('u1').map((o) => o.title)).toEqual(['A']);
    at.now += 61_000;
    expect(ops.get(a.id)).toBeUndefined();
    expect(ops.get(b.id)?.status).toBe('running');
  });
});
