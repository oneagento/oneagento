import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { CONFIG, EnvSecretStore, MemorySecretStore, SECRETS, SecretResolver } from '@oneagento/config';
import type { ConfigService, SecretStore } from '@oneagento/config';
import { DIAGNOSTICS, Diagnostics, ServiceContainer } from '@oneagento/kernel';
import { MEDIA_LINK_SECRET, MediaLinks } from '../src/media.ts';

const NOW = 1_800_000_000_000;

function links(store: SecretStore, publicUrl = '') {
  const services = new ServiceContainer();
  const settings: Record<string, unknown> = { 'media.link_ttl_seconds': 600, 'media.public_base_url': publicUrl, 'server.host': '0.0.0.0', 'server.port': 8000 };
  const secrets = new SecretResolver([store]);
  const diagnostics = new Diagnostics();
  services.provideValue(CONFIG, { get: (path: string) => settings[path] } as unknown as ConfigService);
  services.provideValue(SECRETS, secrets);
  services.provideValue(DIAGNOSTICS, diagnostics);
  return { made: new MediaLinks(services, () => undefined), secrets, diagnostics };
}

describe('links to files', () => {
  // TST-0720 TST-0721 TST-0722 TST-0723
  it('open the file they were made for, until they expire', () => {
    const { made } = links(new MemorySecretStore());
    const token = made.token('med_1', NOW);
    expect(made.verify('med_1', token, NOW)).toBe(true);
    expect(made.verify('med_1', token, NOW + 599_000)).toBe(true);
    expect(made.verify('med_1', token, NOW + 601_000)).toBe(false);
    expect(made.verify('med_2', token, NOW)).toBe(false);
    // Moving the expiry breaks the signature.
    expect(made.verify('med_1', token.replace(/^\d+/, String(NOW / 1000 + 9999)), NOW)).toBe(false);
    for (const bad of [undefined, '', '.', 'garbage', 'a.b', `${NOW}.`, `${NOW}.zz`]) expect(made.verify('med_1', bad, NOW), String(bad)).toBe(false);
  });

  // TST-0724
  it('carry the address of this server, or the public one', () => {
    expect(links(new MemorySecretStore()).made.url('med_1')).toMatch(/^http:\/\/127\.0\.0\.1:8000\/media\/med_1\?token=\d+\.[0-9a-f]{64}$/);
    expect(links(new MemorySecretStore(), 'https://bot.example.com/').made.url('med_1')).toMatch(/^https:\/\/bot\.example\.com\/media\/med_1\?token=/);
  });

  // TST-0715 TST-0716 TST-0718 TST-0719
  it('are signed with a key of their own, made once and stored, so they work after a restart', () => {
    const store = new MemorySecretStore();
    const first = links(store);
    const token = first.made.token('med_1', NOW);
    const key = first.secrets.lookup(MEDIA_LINK_SECRET) as string;
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    // The key that signs is that one: not the admin token, nor anything else the instance has.
    const [expiry, signature] = token.split('.');
    expect(signature).toBe(createHmac('sha256', key).update(`med_1:${expiry}`).digest('hex'));
    const restarted = links(store);
    expect(restarted.made.verify('med_1', token, NOW)).toBe(true);
    expect(restarted.secrets.lookup(MEDIA_LINK_SECRET)).toBe(key);
    expect(restarted.diagnostics.snapshot().status).toBe('ok');
  });

  // TST-0717
  it('work until the process stops when the key cannot be stored, and /health says so', () => {
    const { made, diagnostics } = links(new EnvSecretStore({}));
    const token = made.token('med_1', NOW);
    expect(made.verify('med_1', token, NOW)).toBe(true);
    expect(diagnostics.get('media-links')).toMatchObject({ status: 'degraded', fix: { path: MEDIA_LINK_SECRET } });
    expect(links(new EnvSecretStore({})).made.verify('med_1', token, NOW)).toBe(false);
  });
});
