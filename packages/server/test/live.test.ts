import { describe, expect, it } from 'vitest';
import type { AuthContext, AuthService } from '@oneagento/auth';
import { silentLogger } from '@oneagento/kernel';
import { operator } from '@oneagento/testkit';
import { LiveConnections } from '../src/live.ts';

describe('re-checking live connections', () => {
  it('a credential revoked while a check is under way still closes its connection, although it was already passed', async () => {
    const revoked = new Set<string>();
    const closed: string[] = [];
    const holder: { connections?: LiveConnections } = {};
    const checked: string[] = [];
    const authenticate = async (context: unknown) => {
      const id = (context as { id: string }).id;
      const ok = !revoked.has(id);
      checked.push(id);
      // `first` has been found in order; while `second` is checked, `first` is revoked and asks for a check of its own.
      if (id === 'second' && !revoked.has('first')) {
        revoked.add('first');
        void holder.connections?.recheck();
      }
      await Promise.resolve();
      return ok ? operator({ id }) : undefined;
    };
    const connections = new LiveConnections(() => ({ authenticate }) as unknown as AuthService, silentLogger);
    holder.connections = connections;
    for (const id of ['first', 'second']) connections.add({ context: { id } as unknown as AuthContext, principalId: id, close: () => void closed.push(id) });
    expect(await connections.recheck()).toBe(1);
    expect(closed).toEqual(['first']);
    expect(connections.size).toBe(1);
    expect(checked).toEqual(['first', 'second', 'first', 'second']);
    expect(await connections.recheck()).toBe(0);
  });
});
