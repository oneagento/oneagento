import { describe, expect, it } from 'vitest';
import { agentAbove, keyFor } from '../app/src/lib/address.ts';

describe('where the web app finds its agent', () => {
  it('is one level above the pages, also below the path of a gateway', () => {
    for (const [page, agent] of [
      ['http://127.0.0.1:14014/ui/', 'http://127.0.0.1:14014'],
      ['https://agent.example.com/ui/#/settings/models', 'https://agent.example.com'],
      ['https://api.example.com/support/1.0/ui/?x=1#agento_login=abc', 'https://api.example.com/support/1.0'],
      ['https://api.example.com/support/1.0/ui/index.html', 'https://api.example.com/support/1.0'],
    ] as const) expect(agentAbove(page)).toBe(agent);
  });

  it('keeps the access to each agent of one website apart', () => {
    expect(keyFor('https://agent.example.com', 'adminToken')).toBe('adminToken'); // as before, so nobody has to sign in again
    expect(keyFor('https://api.example.com/shop', 'adminToken')).toBe('/shop:adminToken');
    expect(keyFor('https://api.example.com/salon', 'adminToken')).toBe('/salon:adminToken');
  });
});
