/** Owner decisions of 2026-12-25 (issue #81, 11 D24): paging, restart, v2 network routes, the notice level. */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CONFIG } from '@oneagento/config';
import type { Feature } from '@oneagento/config';
import { DIAGNOSTICS } from '@oneagento/kernel';
import { mcpFeature } from '@oneagento/mcp';
import { RESTART } from '@oneagento/server';
import { CONVERSATIONS, SECURITY_EVENTS } from '@oneagento/store';
import { NOTIFICATIONS, notifierFeature, triggersFeature } from '@oneagento/triggers';
import { EXIT, main } from '../src/index.ts';
import { boot, call, freePort } from './a2a-harness.ts';
import type { Instance } from './a2a-harness.ts';

const plain = (yaml = '', features: Feature[] = [triggersFeature(), notifierFeature()]) => boot('', [], { a2a: false, yaml, features });

async function walk(at: Instance, path: string, key: string): Promise<{ ids: string[]; pages: number }> {
  const ids: string[] = [];
  let cursor: string | null = null;
  let pages = 0;
  do {
    const r = await call(at, 'GET', `${path}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    expect(r.status).toBe(200);
    ids.push(...(r.json[key] as { id: string | number }[]).map((x) => String(x.id)));
    cursor = r.json.nextCursor as string | null;
    pages++;
  } while (cursor && pages < 20);
  return { ids, pages };
}

describe('paging newest-first lists (ISS-100)', () => {
  it('walks every conversation once, also when several share a timestamp; an old client sees no difference', async () => {
    const at = await plain();
    const store = at.app.kernel.services.get(CONVERSATIONS);
    for (let i = 0; i < 7; i++) await store.createSession({ ownerUserId: 'owner', agent: 'assistant', kind: 'chat' });
    await store.createSession({ ownerUserId: 'someone-else', agent: 'assistant', kind: 'chat' });
    const all = (await call(at, 'GET', '/api/v2/sessions')).json;
    expect(all.sessions).toHaveLength(7);
    expect(all.nextCursor).toBeNull();
    const { ids, pages } = await walk(at, '/api/v2/sessions?limit=3', 'sessions');
    expect(ids).toEqual((all.sessions as { id: string }[]).map((s) => s.id));
    expect(pages).toBe(3);
    // The last page is exactly full: no empty page after it.
    expect((await walk(at, '/api/v2/sessions?limit=7', 'sessions')).pages).toBe(1);
  });

  it('walks alerts and the audit trail, and refuses a cursor that is not one of its own', async () => {
    const at = await plain();
    const alerts = at.app.kernel.services.get(NOTIFICATIONS);
    for (let i = 0; i < 5; i++) await alerts.create({ userId: 'owner', source: 'agent', level: 'info', text: `t${i}`, handover: '' });
    const n = await walk(at, '/api/v2/notifications?limit=2', 'notifications');
    expect(new Set(n.ids).size).toBe(5);
    const audit = at.app.kernel.services.get(SECURITY_EVENTS);
    for (let i = 0; i < 5; i++) await audit.append('test.page', { i });
    const e = await walk(at, '/api/v2/security-events?kind=test.page&limit=2', 'events');
    expect(e.ids).toHaveLength(5);
    expect(new Set(e.ids).size).toBe(5);
    const other = (await call(at, 'GET', '/api/v2/notifications?limit=1')).json.nextCursor as string;
    expect((await call(at, 'GET', `/api/v2/security-events?cursor=${other}`)).status).toBe(400);
    expect((await call(at, 'GET', '/api/v2/sessions?cursor=nonsense')).status).toBe(400);
  });
});

describe('restart over the API (ISS-084)', () => {
  it('is off by default, needs full access and a process that will exit', async () => {
    const at = await plain('auth:\n  authenticators:\n    - {type: operator_token, role: operator}\n    - {type: api_key}\n  roles:\n    cfg: {scopes: ["config:write"]}\n');
    const restart = (token?: string) => call(at, 'POST', '/api/v2/system/restart', token ? { token } : {});
    expect((await restart()).json).toMatchObject({ status: 409, code: 'restart_disabled' });
    at.app.config.patch([{ path: 'server.restart', value: 'exit' }], { kind: 'operator', id: 'test' });
    // Embedded, not `agento run`: nothing waits for it.
    expect((await restart()).json).toMatchObject({ status: 409, code: 'restart_disabled' });
    let asked = false;
    void at.app.kernel.services.get(RESTART).wait().then(() => (asked = true));
    const key = (await call(at, 'POST', '/api/v2/auth/api-keys', { body: { name: 'cfg', role: 'cfg' } })).json.token as string;
    expect((await restart(key)).status).toBe(403);
    expect(asked).toBe(false);
    expect(await restart()).toMatchObject({ status: 202, json: { status: 'restarting' } });
    await expect.poll(() => asked).toBe(true);
    expect((await call(at, 'GET', '/api/v2/security-events?kind=system.restart')).json.events).toHaveLength(1);
  });

  it('an agent may not switch it on', async () => {
    const at = await plain();
    expect(at.app.kernel.services.get(CONFIG).patch([{ path: 'server.restart', value: 'exit' }], { kind: 'agent', id: 'a' }).rejected).toHaveLength(1);
  });

  it('ends `agento run` cleanly with exit code 0, after the caller got its answer', async () => {
    const root = join(mkdtempSync(join(tmpdir(), 'agento-restart-')), '.agento');
    const port = freePort();
    const out: string[] = [];
    const done = main(['run', '--mode', 'server', '--json'], {
      out: (t) => void out.push(t), err: () => undefined, cwd: tmpdir(), untilSignal: () => new Promise(() => undefined),
      env: { AGENTO_HOME: root, AGENTO__SERVER__PORT: String(port), AGENTO__SERVER__RESTART: 'exit', AGENTO_ADMIN_TOKEN: 'restart-test-token' },
    });
    await expect.poll(() => out.length, { timeout: 10_000 }).toBeGreaterThan(0);
    const { readFileSync } = await import('node:fs');
    const token = readFileSync(join(root, 'state', 'admin-token'), 'utf8').trim();
    const res = await fetch(`http://127.0.0.1:${port}/api/v2/system/restart`, { method: 'POST', headers: { authorization: `Bearer ${token}`, connection: 'close' } });
    expect(res.status).toBe(202);
    expect(await done).toBe(EXIT.ok);
  });
});

describe('a config path cannot reach the shared object prototype (#100)', () => {
  it('refuses __proto__ in a path, for a record section too, and stores nothing', async () => {
    const at = await plain('', [mcpFeature({ baseDir: tmpdir() })]);
    for (const path of ['mcp.policy_packs.__proto__.description', 'mcp.policy_packs.__proto__', 'logging.levels.__proto__', '__proto__.x']) {
      const r = await call(at, 'PATCH', '/api/v2/config', { body: { ops: [{ path, value: 'debug' }] } });
      expect(r.json).toMatchObject({ applied: [], rejected: [{ path, reason: 'unknown setting' }] });
    }
    expect(Object.keys(Object.prototype)).toEqual([]);
    expect(({} as Record<string, unknown>).description).toBeUndefined();
  });
});

describe('operator network routes under /api/v2 (11 D24)', () => {
  it('serves every network:manage route under both prefixes, and peer routes only under v1', async () => {
    const at = await boot('', [], { a2a: false, p2p: '' });
    const routes = (at.app.http?.routes ?? []).filter((r) => r.path.includes('/network/'));
    const of = (v: string, managed: boolean) => routes.filter((r) => r.path.startsWith(`/api/${v}/`) && (r.scope === 'network:manage') === managed).map((r) => `${r.method} ${r.path.slice(`/api/${v}`.length)}`).sort();
    expect(of('v2', true)).toEqual(of('v1', true));
    expect(of('v2', true).length).toBeGreaterThanOrEqual(14);
    expect(of('v2', false)).toEqual([]);
    expect((await call(at, 'GET', '/api/v2/network/peers')).json).toEqual({ peers: [] });
    expect((await call(at, 'GET', '/api/v2/network/peers', { token: null })).status).toBe(401);
  });
});

describe('the notice level (ISS-AC-02)', () => {
  it('does not lower the overall status, but keeps its fix', async () => {
    const at = await plain();
    const d = at.app.kernel.services.get(DIAGNOSTICS);
    const before = d.snapshot().status;
    d.for('x').notice('something to set up', { fix: { kind: 'config', hint: 'set it up' } });
    expect(d.snapshot().status).toBe(before);
    expect(d.get('x')).toMatchObject({ status: 'notice', fix: { hint: 'set it up' } });
  });
});
