import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hasScope } from '@oneagento/contracts';
import { createApp } from '../src/index.ts';
import type { App } from '../src/index.ts';

// Route × role authorization matrix (spec 17 ISS-141): every route of the real server, called
// with a credential of every built-in non-operator role (and two custom ones), answers 403
// exactly when the role lacks the route's scope. A route that skipped the check, or a role that
// quietly gained reach, shows up here.

const ROLES = ['device', 'a2a_agent', 'p2p_peer', 'viewer', 'nobody'] as const;
let app: App;
let base = '';
const tokens: Record<string, string> = {};
const scopes: Record<string, string[]> = {};

const freePort = () => new Promise<number>((resolve) => {
  const s = createServer();
  s.listen(0, '127.0.0.1', () => {
    const port = (s.address() as { port: number }).port;
    s.close(() => resolve(port));
  });
});

async function call(method: string, path: string, token: string, body?: unknown): Promise<number> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { connection: 'close', authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  // An event stream has no end; its status is all that is asked here.
  if (res.headers.get('content-type')?.startsWith('text/event-stream')) await res.body?.cancel();
  else await res.arrayBuffer();
  return res.status;
}

beforeAll(async () => {
  const root = join(mkdtempSync(join(tmpdir(), 'agento-authz-')), '.agento');
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'agento.yaml'), [
    'server:', `  port: ${await freePort()}`,
    'auth:', '  authenticators:', '    - {type: operator_token, role: operator}', '    - {type: api_key}',
    '  roles:', '    viewer: {scopes: ["sessions:own"]}', '    nobody: {scopes: []}',
    '',
  ].join('\n'));
  app = await createApp({ root, mode: 'server', env: {}, logSink: () => undefined });
  expect((await app.start()).fatal).toBe(false);
  base = `http://127.0.0.1:${app.http?.boundPort}`;
  const admin = app.adminToken.token;
  for (const role of ROLES) {
    const res = await fetch(`${base}/api/v2/auth/api-keys`, { method: 'POST', headers: { connection: 'close', authorization: `Bearer ${admin}`, 'content-type': 'application/json' }, body: JSON.stringify({ name: role, role }) });
    tokens[role] = ((await res.json()) as { token: string }).token;
    const me = await fetch(`${base}/api/v2/me`, { headers: { connection: 'close', authorization: `Bearer ${tokens[role]}` } });
    scopes[role] = ((await me.json()) as { scopes: string[] }).scopes;
  }
}, 60_000);
afterAll(async () => {
  await app?.stop();
});

describe('route × role authorization matrix (ISS-141)', () => {
  it('every route answers 403 exactly when the role lacks its scope', async () => {
    const routes = (app.http?.routes ?? []).filter((r) => r.scope);
    expect(routes.length).toBeGreaterThan(100);
    const wrong: string[] = [];
    for (const r of routes) {
      const path = r.path.replace(/:[A-Za-z_]+/g, 'x');
      const body = r.method === 'GET' || r.method === 'DELETE' ? undefined : {};
      for (const role of ROLES) {
        const me = { scopes: scopes[role] ?? [] };
        const allowed = r.scope === 'authenticated' || hasScope(me, r.scope as string) || (Boolean(r.session) && hasScope(me, 'sessions:all'));
        const status = await call(r.method, path, tokens[role] as string, body);
        if (status === 401) wrong.push(`${role} ${r.method} ${r.path}: 401 (the key was not accepted)`);
        else if (allowed === (status === 403)) wrong.push(`${role} ${r.method} ${r.path} (scope ${r.scope}): ${status}, expected ${allowed ? 'not 403' : '403'}`);
      }
    }
    expect(wrong).toEqual([]);
  }, 120_000);

  it('what each non-operator role can reach, by scope (a role that gains reach must change this table)', () => {
    const routes = (app.http?.routes ?? []).filter((r) => r.scope);
    const reach = Object.fromEntries(ROLES.map((role) => [role, [...new Set(routes.filter((r) => r.scope === 'authenticated' || hasScope({ scopes: scopes[role] ?? [] }, r.scope as string)).map((r) => r.scope))].sort()]));
    expect(reach).toEqual({
      device: ['authenticated', 'chat:send', 'notifications:read', 'scheduler:read', 'sessions:own'],
      a2a_agent: ['authenticated', 'chat:send'],
      p2p_peer: ['authenticated', 'chat:send'],
      viewer: ['authenticated', 'sessions:own'],
      nobody: ['authenticated'],
    });
    // Nothing an untrusted or narrow role holds reaches settings, credentials, approvals or the logs.
    for (const role of ROLES) {
      expect(reach[role]?.filter((s) => /^(admin|config|auth:|secrets|approvals|logs|diagnostics|mcp|plugins|users)/.test(s as string)), role).toEqual([]);
    }
  });
});
