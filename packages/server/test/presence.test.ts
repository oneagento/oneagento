import { describe, expect, it } from 'vitest';
import type { EngineEvent } from '@oneagento/contracts';
import { FakeClock } from '@oneagento/testkit';
import { Presence } from '../src/presence.ts';

function setup() {
  const seen: EngineEvent[] = [];
  const clock = new FakeClock(1000);
  const presence = new Presence((e) => void seen.push(e), clock);
  const announced = () => seen.flatMap((e) => (e.type === 'presence.changed' ? [[e.sessionId, e.payload.endpoints.map((p) => p.id)]] : []));
  return { presence, clock, announced };
}

describe('who follows a conversation', () => {
  // TST-0695 TST-0696 TST-0697 TST-0700
  it('lists every connection, and each change tells the conversation the new list', async () => {
    const { presence, clock, announced } = setup();
    presence.attach('s1', 'a', 'web');
    await clock.advance(500);
    const leave = presence.attach('s1', 'b', 'ws');
    expect(presence.list('s1')).toEqual([{ id: 'a', surface: 'web', since: 1000 }, { id: 'b', surface: 'ws', since: 1500 }]);
    presence.detach('s1', 'a');
    expect(presence.list('s1').map((e) => e.id)).toEqual(['b']);
    expect(announced()).toEqual([['s1', ['a']], ['s1', ['a', 'b']], ['s1', ['b']]]);
    leave();
    expect(presence.list('s1')).toEqual([]);
    expect(announced().at(-1)).toEqual(['s1', []]);
  });

  // TST-0698
  it('leaving twice, or from where nobody is, changes and announces nothing', () => {
    const { presence, announced } = setup();
    const leave = presence.attach('s1', 'a', 'web');
    presence.attach('s1', 'a', 'web'); // the same connection is one endpoint
    presence.detach('s1', 'ghost');
    presence.detach('nowhere', 'a');
    leave();
    leave();
    expect(announced()).toEqual([['s1', ['a']], ['s1', []]]);
  });

  // TST-0699
  it('conversations do not see each other', () => {
    const { presence, announced } = setup();
    presence.attach('s1', 'a', 'web');
    presence.attach('s2', 'a', 'web');
    presence.detach('s1', 'a');
    expect([presence.list('s1').length, presence.list('s2').length]).toEqual([0, 1]);
    expect(announced()).toEqual([['s1', ['a']], ['s2', ['a']], ['s1', []]]);
  });
});
