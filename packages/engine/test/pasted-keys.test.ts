import { describe, expect, it } from 'vitest';
import { maskKeysInParts, maskPastedKeys, removedKeyNote } from '../src/pasted-keys.ts';

// Built from pieces, so that no scanner takes this file for a leak.
const run = (n: number, chars = 'aB3dE5fG7h') => chars.repeat(Math.ceil(n / chars.length)).slice(0, n);
const KEYS: Record<string, string> = {
  'Telegram bot token': `123456789:${run(35)}`,
  'Discord bot token': `M${run(23)}.${run(6)}.${run(30)}`,
  'model provider key': `sk-${'or'}-v1-${run(48)}`,
  'GitHub token': `ghp${'_'}${run(36)}`,
  'GitLab token': `glpat${'-'}${run(20)}`,
  'package registry token': `npm${'_'}${run(36)}`,
  'AWS access key': `AKIA${run(16, 'ABCDEFGH23456789')}`,
  'Slack token': `xoxb${'-'}${run(30)}`,
  'Stripe key': `sk${'_'}live_${run(24)}`,
  'private key': `-----BEGIN ${'RSA'} PRIVATE KEY-----\n${run(64)}\n-----END RSA PRIVATE KEY-----`,
};

describe('keys pasted into a message', () => {
  it.each(Object.entries(KEYS))('removes a %s and keeps the words around it', (kind, key) => {
    expect(maskPastedKeys(`use ${key}, please`)).toBe(`use [removed by OneAgento: ${kind}], please`);
    expect(maskPastedKeys(`KEY="${key}"`)).toBe(`KEY="[removed by OneAgento: ${kind}]"`);
  });

  it('removes every key of a message, and a private key whose end is missing', () => {
    const all = maskPastedKeys(Object.values(KEYS).join('\n'));
    for (const key of Object.values(KEYS)) expect(all).not.toContain(key);
    expect(maskPastedKeys(`-----BEGIN PRIVATE KEY-----\n${run(200)}`)).toBe('[removed by OneAgento: private key]');
  });

  it.each([
    'sk-learn and scikit-learn', 'task-list-with-a-very-long-name-in-it', 'commit 3f786850e387550fdab836ed7e6dc881de23001b',
    'id 01890a5d-ac96-774b-bcce-b302099a8057', 'https://example.com/a/b?id=1234567890&t=abcdef', 'at 12:30, call 0771234567',
    'npm_config_registry', 'OPENROUTER_API_KEY=${secret:OPENROUTER_API_KEY}', 'model nvidia/nemotron-3.5-lightning:free', 'ses_01mat4wv0h0000xj7z3r935e',
  ])('leaves ordinary text alone: %s', (text) => {
    expect(maskPastedKeys(text)).toBe(text);
  });

  it('stays fast on long hostile text', () => {
    const texts = ['-----BEGIN PRIVATE KEY-----'.repeat(20_000), `M${'a'.repeat(500_000)}`, 'sk-'.repeat(200_000), `${'1'.repeat(300_000)}:`, '-----BEGIN A '.repeat(40_000)];
    const start = performance.now();
    for (const t of texts) maskPastedKeys(t);
    expect(performance.now() - start).toBeLessThan(3000);
  });

  it('cleans data parts too, and leaves files alone', () => {
    const key = KEYS['GitHub token'] as string;
    const media = { type: 'media' as const, mediaId: 'med_1', mime: 'image/png', kind: 'image' as const };
    const out = maskKeysInParts([{ type: 'data', source: 'web', trust: 'untrusted', text: key, json: { a: [key] } }, media]);
    expect(JSON.stringify(out)).not.toContain(key);
    expect(out[1]).toEqual(media);
  });

  it('has a note for the model only when something was removed', () => {
    expect(removedKeyNote([{ type: 'text', text: 'hello' }])).toBeUndefined();
    expect(removedKeyNote([{ type: 'text', text: maskPastedKeys(KEYS['Slack token'] as string) }])).toContain('agento secrets set NAME');
  });
});
