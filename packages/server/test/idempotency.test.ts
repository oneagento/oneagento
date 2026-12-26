import { describe, expect, it } from 'vitest';
import { IdempotencyCache } from '../src/index.ts';

describe('Idempotency-Key cache (spec 17 ISS-100)', () => {
  it('replays a finished answer, refuses a different body or one still running, and forgets after a day', () => {
    let now = 0;
    const cache = new IdempotencyCache({ now: () => now });
    expect(cache.begin('u1\nPOST /x', 'k', { a: 1 })).toBeUndefined();
    expect(() => cache.begin('u1\nPOST /x', 'k', { a: 1 })).toThrow(expect.objectContaining({ status: 409 }));
    cache.finish('u1\nPOST /x', 'k', 201, '{"id":1}');
    expect(cache.begin('u1\nPOST /x', 'k', { a: 1 })).toEqual({ status: 201, answer: '{"id":1}' });
    expect(() => cache.begin('u1\nPOST /x', 'k', { a: 2 })).toThrow(expect.objectContaining({ status: 422 }));
    expect(cache.begin('u2\nPOST /x', 'k', { a: 1 })).toBeUndefined(); // another caller
    now = 24 * 3_600_000 + 1;
    expect(cache.begin('u1\nPOST /x', 'k', { a: 2 })).toBeUndefined();
    expect(() => cache.begin('u1\nPOST /x', 'x'.repeat(201), {})).toThrow(expect.objectContaining({ status: 400 }));
  });

  it('a failed request is forgotten, so a retry runs again', () => {
    const cache = new IdempotencyCache();
    expect(cache.begin('s', 'k', {})).toBeUndefined();
    cache.abandon('s', 'k');
    expect(cache.begin('s', 'k', {})).toBeUndefined();
  });
});
