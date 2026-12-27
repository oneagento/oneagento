import { afterEach, describe, expect, it } from 'vitest';
import type { Locks, RateLimiter } from '@oneagento/kernel';

type Make<T> = () => T | Promise<T>;

/**
 * The behaviour every RateLimiter must have. Each test asks `make` for a fresh limiter, and
 * keys are unique per run, so a shared backend (Redis) needs no cleanup between tests.
 */
export function rateLimiterConformance(name: string, make: Make<RateLimiter>): void {
  describe(`rate limiter (${name})`, () => {
    const run = Math.random().toString(36).slice(2);
    const k = (s: string) => `t:${run}:${s}`;

    it('is a sliding window and treats 0 as unlimited', async () => {
      const l = await make();
      expect([await l.allow(k('w'), 2, 0), await l.allow(k('w'), 2, 30_000), await l.allow(k('w'), 2, 59_000)]).toEqual([true, true, false]);
      expect(await l.allow(k('w'), 2, 60_001)).toBe(true);
      expect(await l.allow(k('w'), 2, 60_002)).toBe(false);
      for (let i = 0; i < 20; i++) expect(await l.allow(k('free'), 0, 0)).toBe(true);
    });

    it('counts each key on its own', async () => {
      const l = await make();
      expect([await l.allow(k('a'), 2, 0), await l.allow(k('a'), 2, 1), await l.allow(k('a'), 2, 2)]).toEqual([true, true, false]);
      expect([await l.allow(k('b'), 2, 3), await l.allow(k('b'), 2, 4)]).toEqual([true, true]);
    });

    it('blocked() reads without recording, and a refused attempt is not counted', async () => {
      const l = await make();
      expect(await l.blocked(k('p'), 2, 0)).toBe(false);
      expect(await l.blocked(k('p'), 2, 0)).toBe(false);
      await l.allow(k('p'), Number.MAX_SAFE_INTEGER, 0);
      await l.allow(k('p'), Number.MAX_SAFE_INTEGER, 1);
      expect(await l.blocked(k('p'), 2, 2)).toBe(true);
      expect(await l.blocked(k('p'), 2, 59_999)).toBe(true);
      expect(await l.blocked(k('p'), 2, 60_000)).toBe(false);
      // Refusals do not extend the window: two allowed, then refusals, then the first expires.
      expect([await l.allow(k('r'), 2, 0), await l.allow(k('r'), 2, 10), await l.allow(k('r'), 2, 20), await l.allow(k('r'), 2, 30)]).toEqual([true, true, false, false]);
      expect(await l.allow(k('r'), 2, 60_001)).toBe(true);
    });

    it('keeps windows of different lengths apart', async () => {
      const l = await make();
      expect(await l.allow(k('h'), 1, 0, 3_600_000)).toBe(true);
      expect(await l.allow(k('h'), 1, 120_000, 3_600_000)).toBe(false);
      expect(await l.allow(k('h'), 1, 120_000)).toBe(true);
      expect(await l.allow(k('h'), 1, 3_600_001, 3_600_000)).toBe(true);
    });

    it('two limiters on the same backend share the counts when the backend is shared', async () => {
      const a = await make();
      const b = await make();
      await a.allow(k('s'), 2, 0);
      await b.allow(k('s'), 2, 1);
      const shared = a.kind !== 'memory';
      expect(await a.allow(k('s'), 2, 2)).toBe(!shared);
    });
  });
}

/**
 * The behaviour every Locks implementation must have. `make` is called for each simulated
 * process; two from one test must contend as two processes would.
 */
export function locksConformance(name: string, make: Make<Locks>, opts: { shared: boolean }): void {
  describe(`locks (${name})`, () => {
    const run = Math.random().toString(36).slice(2);
    const n = (s: string) => `t:${run}:${s}`;
    const open: Locks[] = [];
    const fresh = async () => {
      const l = await make();
      open.push(l);
      return l;
    };
    afterEach(async () => {
      for (const l of open.splice(0)) await l.close();
    });

    it('gives a lock to one holder at a time, and again after release', async () => {
      const a = await fresh();
      const first = await a.tryAcquire(n('one'));
      expect(first?.name).toBe(n('one'));
      expect(first?.lost.aborted).toBe(false);
      expect(await a.tryAcquire(n('one'))).toBeUndefined();
      expect(await a.tryAcquire(n('two'))).toBeDefined();
      await first?.release();
      await first?.release();
      const again = await a.tryAcquire(n('one'));
      expect(again).toBeDefined();
      await again?.release();
    });

    if (opts.shared) {
      it('two processes contend for the same name', async () => {
        const a = await fresh();
        const b = await fresh();
        const held = await a.tryAcquire(n('x'));
        expect(held).toBeDefined();
        expect(await b.tryAcquire(n('x'))).toBeUndefined();
        await held?.release();
        const taken = await b.tryAcquire(n('x'));
        expect(taken).toBeDefined();
        expect(await a.tryAcquire(n('x'))).toBeUndefined();
        await taken?.release();
      });

      it('close() frees every lock for the other process, and marks them lost', async () => {
        const a = await fresh();
        const b = await fresh();
        const one = await a.tryAcquire(n('c1'));
        const two = await a.tryAcquire(n('c2'));
        await a.close();
        expect(one?.lost.aborted).toBe(true);
        expect(two?.lost.aborted).toBe(true);
        expect(await b.tryAcquire(n('c1'))).toBeDefined();
        expect(await b.tryAcquire(n('c2'))).toBeDefined();
      });

      it('a release after another process took the lock does not free it', async () => {
        const a = await fresh();
        const b = await fresh();
        const held = await a.tryAcquire(n('r'));
        await held?.release();
        const theirs = await b.tryAcquire(n('r'));
        expect(theirs).toBeDefined();
        await held?.release();
        expect(await a.tryAcquire(n('r'))).toBeUndefined();
      });
    }
  });
}
