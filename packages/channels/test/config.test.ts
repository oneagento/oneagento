import { describe, expect, it } from 'vitest';
import { ConfigService, MemoryOverlayStore, SchemaRegistry, registerCoreSchema } from '@oneagento/config';
import { registerChannelsSchema } from '../src/feature.ts';

function config(yaml = ''): ConfigService {
  const registry = new SchemaRegistry();
  registerCoreSchema(registry);
  registerChannelsSchema(registry);
  return new ConfigService({ registry, store: new MemoryOverlayStore(), sources: () => ({ instance: { text: yaml, source: 'agento.yaml' }, profile: () => undefined, env: {} }) });
}

describe('channel defaults (spec 10 D-10)', () => {
  it('the default config has both bots off, nobody allowed, and no port shared by two listeners', () => {
    const c = config();
    expect(c.get('channels.telegram')).toMatchObject({ enabled: false, allowed_chat_ids: [], unknown_chat_reply: 'silent' });
    expect(c.get('channels.discord')).toMatchObject({ enabled: false, owner_ids: [], guild_ids: [], allow_dms: false });
    expect(c.get<number>('server.port')).toBe(14014);
    expect(c.get<number>('server.public.port')).toBe(14015);
    expect(c.get<number>('server.port')).not.toBe(c.get<number>('server.public.port'));
  });

  it('the new channel settings are read from the file', () => {
    const c = config('channels:\n  telegram: {unknown_chat_reply: hint}\n  discord: {guild_ids: [g1], allow_dms: true}\n');
    expect(c.get('channels.telegram.unknown_chat_reply')).toBe('hint');
    expect(c.get('channels.discord')).toMatchObject({ guild_ids: ['g1'], allow_dms: true });
  });
});
