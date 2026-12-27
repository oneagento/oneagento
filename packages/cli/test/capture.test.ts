import { mkdtempSync, readFileSync, readdirSync, existsSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { authFeature } from '@oneagento/auth';
import { Session } from '@oneagento/contracts';
import { HOUSEKEEPING, engineFeature } from '@oneagento/engine';
import { DIAGNOSTICS } from '@oneagento/kernel';
import { LLM, llmFeature } from '@oneagento/llm';
import { createApp } from '../src/index.ts';

describe('model debug capture', () => {
  // TST-0453 TST-0454 TST-0455
  it('is off by default, can be switched on live, and never writes the API key', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agento-cap-'));
    const captureDir = join(dir, 'llm');
    const fakeFetch = (async () => new Response(JSON.stringify({ error: { message: 'bad key sk-live-topsecret-123' } }), { status: 401, headers: { 'content-type': 'application/json' } })) as typeof fetch;
    const app = await createApp({
      root: join(dir, '.agento'), mode: 'desktop', listen: false, logSink: () => undefined,
      env: {
        OPENAI_KEY: 'sk-live-topsecret-123',
        AGENTO__PROVIDERS: '[{"id":"p","type":"openai","api_key":"${secret:OPENAI_KEY}"}]',
        AGENTO__MODELS: '[{"id":"primary","provider":"p","model":"gpt-x"}]',
      },
      features: [llmFeature({ captureDir, fetch: fakeFetch }), engineFeature()],
    });
    await app.start();
    try {
      const llm = app.kernel.services.get(LLM);
      const message = { id: 'm1', sessionId: 'ses_1', seq: 1, role: 'user' as const, parts: [{ type: 'text' as const, text: 'hello' }], meta: {}, createdAt: 0 };
      const request = { model: { position: 'agent' }, messages: [message], telemetry: { sessionId: 'ses_1', purpose: 'agent' } };
      await expect(llm.generate(request)).rejects.toMatchObject({ kind: 'auth' });
      expect(existsSync(captureDir)).toBe(false);

      expect(app.config.patch([{ path: 'llm.debug_capture', value: true }], { kind: 'operator', id: 'test' }).rejected).toEqual([]);
      await expect(llm.generate(request)).rejects.toMatchObject({ kind: 'auth' });
      const files = readdirSync(captureDir);
      expect(files).toHaveLength(1);
      expect(files[0]).toMatch(/^ses_1_.*\.json$/);
      const text = readFileSync(join(captureDir, files[0] as string), 'utf8');
      expect(JSON.parse(text)).toMatchObject({ modelId: 'primary', provider: 'p', purpose: 'agent', attempt: 1, error: { kind: 'auth' } });
      // What was really sent, one file for each call (TST-0452).
      expect(JSON.parse(text)).toMatchObject({ sessionId: 'ses_1', requestBody: { model: 'gpt-x', messages: [{ role: 'user', content: expect.anything() as unknown }] } });
      expect(text).not.toContain('sk-live-topsecret-123');
    } finally {
      await app.stop();
    }
  });

  // SEC-V05 / ISS-002: owner-only, capped by age and size, deleted with the conversation, and a warning while on.
  it('keeps files owner-only, caps them by age and size, erases them with the conversation, and warns while on', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agento-cap-'));
    const captureDir = join(dir, 'llm');
    const fakeFetch = (async () => new Response(JSON.stringify({ error: { message: 'nope' } }), { status: 401, headers: { 'content-type': 'application/json' } })) as typeof fetch;
    const app = await createApp({
      root: join(dir, '.agento'), mode: 'desktop', listen: false, logSink: () => undefined,
      env: { AGENTO__PROVIDERS: '[{"id":"p","type":"openai","api_key":"x"}]', AGENTO__MODELS: '[{"id":"primary","provider":"p","model":"gpt-x"}]' },
      features: [authFeature({ adminToken: () => 'admin-token-123456' }), llmFeature({ captureDir, fetch: fakeFetch }), engineFeature()],
    });
    await app.start();
    try {
      const components = () => app.kernel.services.get(DIAGNOSTICS).snapshot().components.map((c) => c.component);
      expect(components()).not.toContain('security:debug_capture_on');
      app.config.patch([{ path: 'llm.debug_capture', value: true }], { kind: 'operator', id: 'test' });
      expect(components()).toContain('security:debug_capture_on');

      const llm = app.kernel.services.get(LLM);
      const ask = (sessionId: string) => {
        const message = { id: `m-${sessionId}`, sessionId, seq: 1, role: 'user' as const, parts: [{ type: 'text' as const, text: 'x'.repeat(2000) }], meta: {}, createdAt: 0 };
        return expect(llm.generate({ model: { position: 'agent' }, messages: [message], telemetry: { sessionId, purpose: 'agent' } })).rejects.toMatchObject({ kind: 'auth' });
      };
      await ask('ses_a');
      await ask('ses_b');
      expect(statSync(captureDir).mode & 0o777).toBe(0o700);
      for (const f of readdirSync(captureDir)) expect(statSync(join(captureDir, f)).mode & 0o777).toBe(0o600);

      // Older than llm.debug_capture_hours: removed by the next write.
      const old = join(captureDir, 'ses_old_2020-01-01_1.json');
      writeFileSync(old, '{}', { mode: 0o600 });
      utimesSync(old, new Date(Date.now() - 48 * 3_600_000), new Date(Date.now() - 48 * 3_600_000));
      await ask('ses_a');
      expect(existsSync(old)).toBe(false);
      expect(readdirSync(captureDir).filter((f) => f.startsWith('ses_a_'))).toHaveLength(2);

      // Erasing a conversation erases its captures, and only its own.
      const report = await app.kernel.services.get(HOUSEKEEPING).eraseSession(Session.parse({ id: 'ses_a', ownerUserId: 'owner', agent: 'assistant', kind: 'chat', visibility: 'normal', state: 'closed', createdAt: 0, lastActiveAt: 0 }));
      expect(report.records['llm-capture']).toBe(2);
      expect(readdirSync(captureDir)).toEqual([expect.stringMatching(/^ses_b_/)]);

      // Over llm.debug_capture_max_mb (here room for one file and a half): the oldest go first.
      const oneFile = statSync(join(captureDir, readdirSync(captureDir)[0] ?? '')).size;
      app.config.patch([{ path: 'llm.debug_capture_max_mb', value: (oneFile * 1.5) / (1024 * 1024) }], { kind: 'operator', id: 'test' });
      await ask('ses_c');
      expect(readdirSync(captureDir)).toEqual([expect.stringMatching(/^ses_c_/)]);

      app.config.patch([{ path: 'llm.debug_capture', value: false }], { kind: 'operator', id: 'test' });
      expect(components()).not.toContain('security:debug_capture_on');
    } finally {
      await app.stop();
    }
  });
});
