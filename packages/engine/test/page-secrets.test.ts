import { describe, expect, it } from 'vitest';
import { PageSecrets } from '../src/page-secrets.ts';

const setup = () => {
  let now = 1_000;
  const secrets = new PageSecrets({ now: () => now, ours: (v) => v.startsWith('ak_') });
  secrets.want(() => ['X-User-Token', 'authorization']);
  return { secrets, later: (ms: number) => { now += ms; } };
};

describe('PageSecrets', () => {
  it('takes only what a tool asked for, and never a credential of the agent', () => {
    const { secrets } = setup();
    expect(secrets.pick({ 'x-user-token': ' abc ', cookie: 'c=1' })).toEqual({ 'x-user-token': 'abc' });
    expect(secrets.pick({ Authorization: 'Bearer abc' })).toEqual({ authorization: 'abc' });
    for (const refused of ['Bearer ak_1', 'ak_1', '', 'a b', 'a\r\nx: 1', 'x'.repeat(8193)]) expect(secrets.pick({ authorization: refused })).toBeUndefined();
    expect(secrets.pick({ 'x-user-token': ['a', 'b'] })).toBeUndefined();
    expect(new PageSecrets({ now: () => 0, ours: () => false }).pick({ authorization: 'abc' })).toBeUndefined();
  });

  it('gives them once, and only for the person who sent them', () => {
    const { secrets } = setup();
    secrets.keep('msg_1', 'mara', { a: '1' });
    expect(secrets.take('msg_1', 'mara')).toEqual({ a: '1' });
    expect(secrets.take('msg_1', 'mara')).toBeUndefined();
    secrets.keep('apr_1', 'operator', { a: '2' });
    expect(secrets.take('apr_1', 'mara')).toBeUndefined();
    expect(secrets.size).toBe(0);
  });

  it('drops them after ten minutes, and the oldest when there are too many', () => {
    const { secrets, later } = setup();
    secrets.keep('old', 'mara', { a: '1' });
    later(10 * 60_000);
    expect(secrets.take('old', 'mara')).toBeUndefined();
    secrets.keep('old', 'mara', { a: '1' });
    later(10 * 60_000);
    for (let i = 0; i <= 10_000; i++) secrets.keep(`m${i}`, 'mara', { a: String(i) });
    expect(secrets.size).toBe(10_000);
    expect(secrets.take('m0', 'mara')).toBeUndefined();
    expect(secrets.take('m10000', 'mara')).toEqual({ a: '10000' });
  });
});
