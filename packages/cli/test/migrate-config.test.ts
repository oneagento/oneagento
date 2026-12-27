import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FileSecretStore } from '@oneagento/config';
import { OAUTH_KIND } from '@oneagento/mcp';
import type { OAuthRecord } from '@oneagento/mcp';
import { CREDENTIALS } from '@oneagento/store';
import { createApp } from '../src/app.ts';
import { main } from '../src/index.ts';
import type { Io } from '../src/main.ts';
import { FAKE, writeRichConfig, writeShippedConfig } from '../../migrate/test/py-config-fixture.ts';

function io(cwd: string): Io & { stdout: string[]; stderr: string[]; text(): string } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return { stdout, stderr, text: () => [...stdout, ...stderr].join('\n'), out: (t) => void stdout.push(t), err: (t) => void stderr.push(t), env: {}, cwd };
}

async function instance(write: (dir: string) => void) {
  const base = mkdtempSync(join(tmpdir(), 'agento-migrate-config-'));
  const py = join(base, 'python');
  write(py);
  const root = join(base, 'node');
  expect(await main(['init', '--home', root], io(base))).toBe(0);
  return { base, py, root };
}

describe('agento migrate config: a Python AgentO configuration into agento.yaml (P8-02, ADR 0029)', () => {
  it('previews without writing, then --apply writes the config, prompt, secrets, admin token and sign-ins', async () => {
    const { base, py, root } = await instance(writeRichConfig);
    const starter = readFileSync(join(root, 'agento.yaml'), 'utf8');
    const preview = io(base);
    expect(await main(['migrate', 'config', '--from', py, '--home', root], preview)).toBe(0);
    expect(preview.text()).toContain('Config preview');
    expect(preview.text()).toContain('profile: public_chatbot');
    expect(preview.text()).toContain('Runtime changes Python itself ignored (left out): agent.max_iterations');
    expect(preview.text()).toMatch(/Check: ✓ the app starts on it/);
    expect(preview.text()).not.toContain(FAKE.openrouter);
    expect(readFileSync(join(root, 'agento.yaml'), 'utf8')).toBe(starter);

    const applied = io(base);
    expect(await main(['migrate', 'config', '--from', py, '--apply', '--home', root], applied)).toBe(0);
    expect(applied.text()).toContain('Converted the configuration');
    expect(readFileSync(join(root, 'agento.yaml'), 'utf8')).toContain('id: kb_reader');
    expect(readFileSync(join(root, 'agents', 'assistant.md'), 'utf8')).toContain('You answer questions about the product.');
    const secrets = new FileSecretStore(join(root, 'secrets.env'));
    expect(secrets.get('TELEGRAM_BOT_TOKEN')).toBe(FAKE.telegram);
    expect(secrets.get('OPENROUTER_API_KEY')).toBe(FAKE.openrouter);
    expect(secrets.get('NGROK_AUTHTOKEN')).toBeUndefined();
    expect(readFileSync(join(root, 'state', 'admin-token'), 'utf8').trim()).toBe(FAKE.admin);
    expect(statSync(join(root, 'state', 'admin-token')).mode & 0o777).toBe(0o600);

    const app = await createApp({ root, mode: 'desktop', env: {}, listen: false, logSink: () => undefined });
    try {
      await app.check();
      expect(app.config.issues().filter((i) => i.severity === 'error')).toEqual([]);
      const record = await app.kernel.services.get(CREDENTIALS).get<OAuthRecord>(OAUTH_KIND, 'notion');
      expect(record?.tokens?.access_token).toBe(FAKE.notionAccess);
      expect(record?.redirectUrl).toBe('http://localhost:8100/oauth/callback');
    } finally {
      await app.stop();
    }
    // Encrypted at rest: the token is nowhere in the instance in the clear.
    expect(readFileSync(join(root, 'secrets.env'), 'utf8')).not.toContain(FAKE.notionAccess);
  });

  it('will not replace a configured agento.yaml without --force, and never replaces a secret this instance has', async () => {
    const { base, py, root } = await instance(writeRichConfig);
    expect(await main(['migrate', 'config', '--from', py, '--apply', '--home', root], io(base))).toBe(0);
    const again = io(base);
    expect(await main(['migrate', 'config', '--from', py, '--apply', '--home', root], again)).toBe(1);
    expect(again.text()).toContain('--force');

    new FileSecretStore(join(root, 'secrets.env')).set('TELEGRAM_BOT_TOKEN', 'node-own-token');
    const before = readFileSync(join(root, 'agento.yaml'), 'utf8');
    const forced = io(base);
    expect(await main(['migrate', 'config', '--from', py, '--apply', '--force', '--home', root], forced)).toBe(0);
    expect(readFileSync(join(root, 'agento.yaml.bak'), 'utf8')).toBe(before);
    expect(new FileSecretStore(join(root, 'secrets.env')).get('TELEGRAM_BOT_TOKEN')).toBe('node-own-token');
    expect(forced.text()).toContain("kept this instance's own value of TELEGRAM_BOT_TOKEN");
    // The webhook secret made up on the first run is kept, not reported as different.
    expect(forced.text()).not.toContain('INBOUND_GITHUB_HOOKS_SECRET (Python');
  });

  it('checks the shipped config cleanly and refuses a folder without config.yaml', async () => {
    const { base, py, root } = await instance(writeShippedConfig);
    const out = io(base);
    expect(await main(['migrate', 'config', '--from', py, '--home', root, '--json'], out)).toBe(0);
    const json = JSON.parse(out.stdout.join('\n')) as { check: { errors: string[] }; plugins: string[] };
    expect(json.check.errors).toEqual([]);
    expect(json.plugins).toEqual(['@oneagento/network-webrtc', '@oneagento/tui']);

    const none = io(base);
    expect(await main(['migrate', 'config', '--from', base, '--home', root], none)).toBe(1);
    expect(none.text()).toContain('has no config.yaml');
  });

  it('reports a Python value Node cannot use (Node keeps its default for it)', async () => {
    const { base, py, root } = await instance((dir) => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'config.yaml'), 'command_tools:\n  default_timeout_ms: "soon"\n');
    });
    const out = io(base);
    expect(await main(['migrate', 'config', '--from', py, '--home', root, '--quiet'], out)).toBe(0);
    expect(out.text()).toContain('! command_tools.default_timeout_ms: Invalid input: expected number, received string; using the default');
    expect(out.text()).not.toContain('agento.yaml:');
  });
});
