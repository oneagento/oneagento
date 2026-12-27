/** P8-04 follow-up fixes (issues #89–#93) that need a whole instance. */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { authFeature, postureBlocking } from '@oneagento/auth';
import { telegramFeature, telegramPosture } from '@oneagento/channel-telegram';
import { channelsFeature } from '@oneagento/channels';
import { CONFIG } from '@oneagento/config';
import type { Feature } from '@oneagento/config';
import { andSelectors } from '@oneagento/contracts';
import { AGENTS, HOUSEKEEPING, TOOLS, engineFeature } from '@oneagento/engine';
import type { ToolContext } from '@oneagento/engine';
import { DIAGNOSTICS } from '@oneagento/kernel';
import type { ServiceContainer } from '@oneagento/kernel';
import { llmFeature } from '@oneagento/llm';
import { mcpFeature } from '@oneagento/mcp';
import { P2P_STORE } from '@oneagento/p2p';
import { serverFeature } from '@oneagento/server';
import { CONVERSATIONS } from '@oneagento/store';
import { FakeLlm } from '@oneagento/testkit';
import { NOTIFICATIONS, notifierFeature, triggersFeature } from '@oneagento/triggers';
import { createApp } from '../src/index.ts';
import { formatReport } from '../src/report.ts';
import { boot, call, fakeLlmFeature, running } from './a2a-harness.ts';

async function until<T>(pick: () => T | undefined, what: string, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = pick();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('request-body strings in a2a, p2p, schedules and content parts are bounded (#89, spec 17 ISS-030)', () => {
  const instance = () => boot('', [], { p2p: '', features: [triggersFeature()] });

  it('every free-text field of these packages\' request bodies and queries has a length bound', async () => {
    const at = await instance();
    const MODULES = new Set(['a2a', 'a2a-oauth', 'p2p', 'scheduler', 'scheduler-compat-v1']);
    const unbounded: string[] = [];
    const walk = (node: unknown, where: string): void => {
      if (!node || typeof node !== 'object') return;
      const n = node as Record<string, unknown>;
      const type = n.type;
      if ((type === 'string' || (Array.isArray(type) && type.includes('string'))) && !['maxLength', 'enum', 'const', 'format', 'pattern'].some((k) => k in n)) unbounded.push(where);
      for (const [k, v] of Object.entries((n.properties ?? {}) as Record<string, unknown>)) walk(v, `${where}.${k}`);
      if (n.items) walk(n.items, `${where}[]`);
      for (const k of ['anyOf', 'oneOf', 'allOf']) for (const v of (n[k] ?? []) as unknown[]) walk(v, where);
    };
    const routes = at.app.http?.routes ?? [];
    for (const r of routes) {
      if (!MODULES.has(r.module ?? '')) continue;
      for (const [part, schema] of [['body', r.body], ['query', r.query]] as const) {
        if (schema) walk(z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }), `${r.method} ${r.path} ${part}`);
      }
    }
    // A message's content parts: every field but the text, which only the body limit bounds.
    const send = routes.find((r) => r.method === 'POST' && r.path === '/api/v2/messages');
    expect(send?.body).toBeDefined();
    walk(z.toJSONSchema(send?.body as z.ZodType, { io: 'input', unrepresentable: 'any' }), 'POST /api/v2/messages body');
    expect(unbounded.filter((w) => !/^POST \/api\/v2\/messages body\.(text|content\[\]\.text)$/.test(w))).toEqual([]);
    expect(routes.filter((r) => MODULES.has(r.module ?? '')).length).toBeGreaterThan(15);
  });

  it('an over-long field gets 400 naming the field', async () => {
    const at = await instance();
    const long = (n: number) => 'x'.repeat(n + 1);
    const cases: [string, string, unknown, string][] = [
      ['POST', '/oauth/register', { client_name: long(200) }, 'client_name'],
      ['POST', '/oauth/register', { agent_card_url: `https://a.example/${long(2048)}` }, 'agent_card_url'],
      ['POST', '/api/v1/a2a/connections/accept', { client_id: long(200) }, 'client_id'],
      ['POST', '/api/v2/a2a/tokens', { name: long(200) }, 'name'],
      ['POST', '/api/v2/a2a/peers', { url: `https://a.example/${long(2048)}` }, 'url'],
      ['POST', '/api/v1/network/connect', { url: `https://a.example/${long(2048)}` }, 'url'],
      ['POST', '/api/v1/network/webrtc/accept', { invite_code: long(16 * 1024) }, 'invite_code'],
      ['POST', '/api/v1/network/webrtc/complete', { answer_code: long(16 * 1024) }, 'answer_code'],
      ['POST', '/api/v2/schedules', { description: 'remind me', inSeconds: 60, timezone: long(100) }, 'timezone'],
      ['POST', '/api/v2/schedules', { description: 'remind me', inSeconds: 60, agent: long(200) }, 'agent'],
      ['POST', '/engine/scheduler/jobs', { task_description: 'remind me', fire_at_utc: '2030-01-01T00:00:00Z', recurrence_rule: long(500) }, 'recurrence_rule'],
      ['POST', '/api/v2/messages', { content: [{ type: 'media', mediaId: long(200), mime: 'image/png', kind: 'image' }] }, 'content.0.mediaId'],
      ['POST', '/api/v2/messages', { content: [{ type: 'media', mediaId: 'm1', mime: 'image/png', kind: 'image', filename: long(255) }] }, 'content.0.filename'],
      ['POST', '/api/v2/messages', { content: [{ type: 'data', source: long(2048), trust: 'untrusted', text: 'hi' }] }, 'content.0.source'],
    ];
    for (const [method, path, body, field] of cases) {
      const res = await call(at, method, path, { body, ...(path.startsWith('/oauth') || path.startsWith('/api/v1/a2a') ? { token: null } : {}) });
      expect({ path, field, status: res.status }).toEqual({ path, field, status: 400 });
      expect(res.json.errors.map((e: { path: string }) => e.path)).toContain(field);
    }
  });
});

describe('shutdown tells v1 clients and stops MCP servers first (#90, spec 17 ISS-117)', () => {
  it('the v1 compat socket sends server_shutdown before its 1001 close', async () => {
    const at = await boot('', [], { a2a: false });
    const ws = new WebSocket(`${at.base.replace('http', 'ws')}/engine/ws/shutdown-tab`, ['agento.v1', `agento.admin.${encodeURIComponent(at.admin)}`]);
    const frames: Record<string, unknown>[] = [];
    let closed: number | undefined;
    ws.addEventListener('message', (m) => void frames.push(JSON.parse(String(m.data))));
    ws.addEventListener('close', (e) => void (closed = e.code));
    await until(() => frames.find((f) => f.type === 'session_ready'), 'session_ready');
    running.splice(running.indexOf(at.app), 1);
    await at.app.stop();
    expect(await until(() => closed, 'the close')).toBe(1001);
    expect(frames.at(-1)).toMatchObject({ type: 'server_shutdown', reason: 'server is stopping' });
  });

  it('MCP stdio servers stop in the drain phase, before HTTP; a call they cut off says OneAgento is shutting down', async () => {
    const fixture = fileURLToPath(new URL('../../mcp/test/fixtures/server.ts', import.meta.url));
    const root = join(mkdtempSync(join(tmpdir(), 'agento-h2-mcp-')), '.agento');
    mkdirSync(root, { recursive: true });
    let toolWhileServicesStop: boolean | undefined;
    let has: (name: string) => boolean = () => true;
    // A supervised service stops with HTTP and the bots: by then the MCP server must be gone.
    const probe: Feature = {
      name: 'stop-probe',
      plugin: { name: 'stop-probe', setup: (ctx) => ctx.supervise({ name: 'stop-probe', start: async () => undefined, stop: async () => void (toolWhileServicesStop = has('slow')) }) },
    };
    const at = await boot('', [], {
      a2a: false, root, features: [mcpFeature({ baseDir: root }), probe],
      yaml: `mcp:\n  clients:\n    - {id: fx, command: "${process.execPath}", args: ["${fixture}"]}\n`,
    });
    const registry = at.app.kernel.services.get(TOOLS);
    has = (name) => registry.get(name) !== undefined;
    const slow = await until(() => registry.get('slow'), 'the MCP tools');
    const pending = slow.execute({ ms: 20_000 }, { signal: new AbortController().signal } as unknown as ToolContext);
    await new Promise((r) => setTimeout(r, 200));
    running.splice(running.indexOf(at.app), 1);
    await at.app.stop();
    expect(toolWhileServicesStop).toBe(false);
    const outcome = await pending;
    expect(outcome).toMatchObject({ status: 'error' });
    expect(JSON.stringify(outcome)).toContain("MCP server 'fx' was stopped because OneAgento is shutting down");
  });
});

describe('small fixes (#91)', () => {
  it('1: a selector naming glob_files_tool still matches glob_files, with a config warning', async () => {
    const at = await boot('', [], { a2a: false, yaml: 'agents:\n  catalog:\n    - {id: finder, tools: {names: [glob_files_tool, read_file]}}\n    - {id: blind, tools: {exclude: [glob_files_tool]}}\n' });
    const glob = at.app.kernel.services.get(TOOLS).get('glob_files');
    expect(glob).toBeDefined();
    const agents = at.app.kernel.services.get(AGENTS);
    expect(andSelectors(agents.get('finder').tools)('glob_files', glob!.meta)).toBe(true); // eslint-disable-line @typescript-eslint/no-non-null-assertion
    expect(andSelectors(agents.get('blind').tools)('glob_files', glob!.meta)).toBe(false); // eslint-disable-line @typescript-eslint/no-non-null-assertion
    const warnings = at.app.config.issues().filter((i) => i.message.includes('glob_files_tool'));
    expect(warnings).toEqual([
      expect.objectContaining({ severity: 'warning', path: 'agents.catalog[finder].tools.names', message: "'glob_files_tool' is the old name of 'glob_files'; it still works, but write 'glob_files'" }),
      expect.objectContaining({ severity: 'warning', path: 'agents.catalog[blind].tools.exclude' }),
    ]);
  });

  it('3: a component with one problem shows it once: the llm detail does not repeat the summary', async () => {
    const root = join(mkdtempSync(join(tmpdir(), 'agento-h2-llm-')), '.agento');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'agento.yaml'), 'server:\n  port: 1\n');
    const app = await createApp({ root, mode: 'server', env: {}, listen: false, logSink: () => undefined, features: [authFeature({ adminToken: () => 'x' }), llmFeature(), engineFeature()] });
    await app.check();
    const llm = app.kernel.services.get(DIAGNOSTICS).get('plugin:llm');
    expect(llm).toMatchObject({ status: 'notice', summary: 'positions.agent: no model configured' });
    expect(llm?.detail).toBeUndefined();
    const report = formatReport(app.kernel.services.get(DIAGNOSTICS).snapshot());
    expect(report.split('positions.agent: no model configured').length - 1).toBe(1);
    // The report never repeats a summary as its own detail, whoever sets it.
    const one = formatReport({ status: 'degraded', ready: true, components: [{ component: 'x', status: 'degraded', summary: 'same words', detail: 'same words' }] } as never);
    expect(one.split('same words').length - 1).toBe(1);
  });

  it('5: the erasure report counts the alerts and P2P rows unlinked from an erased conversation', async () => {
    const at = await boot('', [{ text: 'ok' }], { a2a: false, p2p: '', features: [triggersFeature(), notifierFeature()] });
    const sid = (await call(at, 'POST', '/api/v2/messages', { body: { text: 'hello', wait: true } })).json.sessionId as string;
    const services = at.app.kernel.services;
    const p2p = services.get(P2P_STORE);
    await p2p.remember({ peerId: 'agt_peer', peerUrl: 'https://peer.example', e2e: true });
    await p2p.setSession('agt_peer', sid);
    await p2p.hold({ heldId: 'hld_1', peerId: 'agt_peer', sessionId: sid, kind: 'reply', text: 'held reply', args: undefined });
    const session = await services.get(CONVERSATIONS).getSession(sid);
    await services.get(NOTIFICATIONS).create({ userId: session!.ownerUserId, source: 'test', level: 'info', text: 'from it', handover: '', originSessionId: sid }); // eslint-disable-line @typescript-eslint/no-non-null-assertion
    const report = await services.get(HOUSEKEEPING).eraseSession(session!); // eslint-disable-line @typescript-eslint/no-non-null-assertion
    expect(report).toMatchObject({ sessions: 1, records: { p2p: 2, notifications: 1 } });
  });

  it('6: an agent the config left out is reported by the config; the engine only refers to it', async () => {
    const at = await boot('', [], { a2a: false, yaml: 'agents:\n  default: bad\n  catalog:\n    - {id: bad, budget: {max_steps: "lots"}}\n    - {id: child, extends: bad}\n' });
    const config = at.app.config.issues().filter((i) => i.path?.startsWith('agents.catalog[bad]'));
    expect(config).toHaveLength(1);
    expect(config[0]?.message).toContain('agents.catalog[bad] is left out until this is fixed');
    const engine = at.app.kernel.services.get(DIAGNOSTICS).get('plugin:engine');
    expect(engine?.detail?.split('\n')).toEqual([
      "agents.catalog[child]: extends agent 'bad', which the config left out (see the config problem); not loaded either",
      "agents.default: the config left out agent 'bad' (see the config problem); using 'assistant'",
    ]);
    // An agent that is simply missing is still named as such.
    expect(at.app.kernel.services.get(AGENTS).problems()).toContainEqual({ path: 'agents.default', message: "agent 'bad' is not defined; using 'assistant'" });
  });
});

describe('one posture check, postureBlocking(surface), for http, the chat bots and a2a (#92)', () => {
  const OPEN = 'auth:\n  authenticators:\n    - {type: operator_token, role: operator}\n    - {type: visitor, role: guest}\n  roles:\n    guest: {scopes: [chat]}\n';
  const TELEGRAM_OPEN = 'channels:\n  telegram:\n    enabled: true\n    allowed_chat_ids: [all]\n';
  const checked = async (yaml: string, mode: 'desktop' | 'server') => {
    const root = join(mkdtempSync(join(tmpdir(), 'agento-h2-posture-')), '.agento');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'agento.yaml'), yaml);
    const offline = (async () => new Response('offline', { status: 503 })) as typeof fetch;
    const app = await createApp({
      root, mode, env: { TELEGRAM_BOT_TOKEN: '123:abc' }, listen: false, logSink: () => undefined,
      features: [authFeature({ adminToken: () => 'agt_x' }), fakeLlmFeature(new FakeLlm([])), engineFeature(), serverFeature({ mode, listen: false }), channelsFeature(), telegramFeature({ fetch: offline })],
    });
    await app.check();
    return app;
  };
  const codes = (services: ServiceContainer, surface: string, mode?: 'desktop' | 'server') => postureBlocking(services, surface, mode ? { mode } : {}).map((f) => f.code);

  it('http: an open unrestricted role blocks a server, not a desktop that listens locally, and not once accepted', async () => {
    expect(codes((await checked(OPEN, 'server')).kernel.services, 'http', 'server')).toContain('open_role_unrestricted:guest');
    expect(codes((await checked(OPEN, 'desktop')).kernel.services, 'http', 'desktop')).toEqual([]);
    expect(codes((await checked(`${OPEN}security:\n  accept_risks: ["open_role_unrestricted:guest"]\n`, 'server')).kernel.services, 'http', 'server')).not.toContain('open_role_unrestricted:guest');
  });

  it('telegram: the channel runner refuses through the same check, on a local desktop too, and its own rule still refuses without the posture service', async () => {
    const app = await checked(TELEGRAM_OPEN, 'desktop');
    const services = app.kernel.services;
    expect(codes(services, 'telegram', 'desktop')).toEqual(['telegram_open_as_owner']);
    expect(services.get(DIAGNOSTICS).get('plugin:channel-telegram')).toMatchObject({ status: 'failed', summary: expect.stringContaining('would answer anyone as the owner') });
    // No posture service (auth not loaded): the surface's own rule decides, the same way.
    const bare = { tryGet: () => undefined, get: () => services.get(CONFIG) } as unknown as ServiceContainer;
    expect(postureBlocking(bare, 'telegram', { rule: telegramPosture }).map((f) => f.code)).toEqual(['telegram_open_as_owner']);
    // Accepted: the runner no longer refuses.
    const accepted = (await checked(`${TELEGRAM_OPEN}security:\n  accept_risks: [telegram_open_as_owner]\n`, 'desktop')).kernel.services;
    expect(codes(accepted, 'telegram')).toEqual([]);
    expect(accepted.get(DIAGNOSTICS).get('plugin:channel-telegram')?.status).not.toBe('failed');
  });

  it('a2a: auto_approve is held back through the same check until a2a_auto_approve is accepted', async () => {
    const held = await boot('    auto_approve: true\n');
    expect(codes(held.app.kernel.services, 'a2a', 'desktop')).toEqual(['a2a_auto_approve']);
    expect((await call(held, 'POST', '/oauth/register', { token: null, body: { client_name: 'agent-y' } })).status).toBe(202);
    const accepted = await boot('    auto_approve: true\n', [], { yaml: 'security:\n  accept_risks: [a2a_auto_approve]\n' });
    expect(codes(accepted.app.kernel.services, 'a2a')).toEqual([]);
    expect((await call(accepted, 'POST', '/oauth/register', { token: null, body: { client_name: 'agent-y' } })).status).toBe(201);
  });
});
