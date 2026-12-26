import { describe, expect, it } from 'vitest';
import { HttpProblem, Router } from '../src/index.ts';

const handler = () => ({});

describe('route registration', () => {
  // TST-0772
  it('refuses a route that declares neither a scope nor a public reason, or both', () => {
    const r = new Router();
    expect(() => r.add({ method: 'GET', path: '/a', handler })).toThrow(/exactly one/);
    expect(() => r.add({ method: 'GET', path: '/a', scope: 'config:read', public: 'why', handler })).toThrow(/exactly one/);
    r.add({ method: 'GET', path: '/a', scope: 'config:read', handler });
    r.add({ method: 'GET', path: '/b', public: 'probe', handler });
    expect(r.routes).toHaveLength(2);
  });

  it('refuses duplicates and session routes without a session in the path', () => {
    const r = new Router();
    r.add({ method: 'GET', path: '/a', scope: 'x', handler });
    expect(() => r.add({ method: 'GET', path: '/a', scope: 'x', handler })).toThrow(/twice/);
    expect(() => r.add({ method: 'GET', path: '/s', scope: 'x', session: true, handler })).toThrow(/:sessionId/);
  });

  it('serialises problems as RFC 9457 documents', () => {
    expect(new HttpProblem(403, 'Forbidden', 'no', { code: 'forbidden' }).toJSON()).toEqual({ type: 'about:blank', title: 'Forbidden', status: 403, detail: 'no', code: 'forbidden' });
    expect(new HttpProblem(500, 'Internal Server Error').toJSON()).toEqual({ type: 'about:blank', title: 'Internal Server Error', status: 500 });
  });
});
