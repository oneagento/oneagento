/** Shared by the A2A tests: instances on their own ports, loopback allowed for egress. */
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect } from 'vitest';
import { a2aFeature, registerMessage } from '@oneagento/a2a';
import { authFeature } from '@oneagento/auth';
import type { Feature } from '@oneagento/config';
import { engineFeature } from '@oneagento/engine';
import { LLM, registerLlmSchema } from '@oneagento/llm';
import type { Gateway } from '@oneagento/llm';
import { AgentIdentity, networkFeature } from '@oneagento/network';
import { p2pFeature } from '@oneagento/p2p';
import { serverFeature } from '@oneagento/server';
import { toolsCoreFeature } from '@oneagento/tools-core';
import { FakeLlm } from '@oneagento/testkit';
import type { ScriptStep } from '@oneagento/testkit';
import { createApp } from '../src/index.ts';
import type { App } from '../src/index.ts';

export const fakeLlmFeature = (llm: FakeLlm): Feature => ({
  name: 'llm', schema: registerLlmSchema,
  plugin: { name: 'llm', setup: (ctx) => void ctx.services.provideValue(LLM, llm as unknown as Gateway) },
});

export async function freePorts(n: number): Promise<number[]> {
  const servers = await Promise.all(Array.from({ length: n }, () => new Promise<Server>((resolve) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => resolve(s));
  })));
  const ports = servers.map((s) => (s.address() as { port: number }).port);
  await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
  return ports;
}
const PORTS = await freePorts(40);
let nextPort = 0;
export const freePort = (): number => PORTS[nextPort++ % PORTS.length] as number;

export interface Instance { app: App; base: string; admin: string; root: string }
export const running: App[] = [];

/** One instance on its own port, its public address = its local one, loopback allowed for egress. */
/** `server` holds extra lines for a2a.server (indented four spaces). */
export async function boot(server = '', script: ScriptStep[] = [], opts: { a2a?: boolean; allowLoopback?: boolean; root?: string; yaml?: string; logs?: Record<string, unknown>[]; p2p?: string; publicPort?: number; features?: Feature[] } = {}): Promise<Instance> {
  const root = opts.root ?? join(mkdtempSync(join(tmpdir(), 'agento-a2a-oauth-')), '.agento');
  mkdirSync(root, { recursive: true });
  const port = freePort();
  const base = `http://127.0.0.1:${port}`;
  const on = opts.a2a === false ? '' : `a2a:\n  server:\n    enabled: true\n    public_url: ${base}\n${server}`;
  const egress = opts.allowLoopback === false ? '' : 'egress:\n  allow_hosts: ["127.0.0.1"]\n';
  // `p2p` holds extra lines for network.p2p (indented four spaces); P2P is on, its public address the local one.
  // `publicPort`: the public listener runs there, and P2P gives that address out instead.
  const pub = opts.publicPort ? `  public:\n    enabled: true\n    port: ${opts.publicPort}\n` : '';
  const p2pUrl = opts.publicPort ? `http://127.0.0.1:${opts.publicPort}` : base;
  const p2p = opts.p2p === undefined ? '' : `network:\n  p2p:\n    enabled: true\n    public_url: ${p2pUrl}\n${opts.p2p}`;
  writeFileSync(join(root, 'agento.yaml'), `server:\n  port: ${port}\n  validate_responses: true\n${pub}${on}${egress}${p2p}${opts.yaml ?? ''}`);
  let admin = '';
  const app = await createApp({
    root, mode: 'server', env: {}, logSink: (r) => void opts.logs?.push(r),
    features: [authFeature({ adminToken: () => admin }), fakeLlmFeature(new FakeLlm(script)), engineFeature(), toolsCoreFeature({ baseDir: root }), networkFeature({ baseDir: root }), a2aFeature({ version: '9.9.9', baseDir: root }), serverFeature({ mode: 'server' }),
      ...(opts.p2p === undefined ? [] : [p2pFeature({ dialDelaysMs: [0, 50, 100, 200], redialDelaysMs: [50, 100, 200] })]), ...(opts.features ?? [])],
  });
  admin = app.adminToken.token;
  running.push(app);
  expect((await app.start()).failed).toEqual([]);
  expect(`http://127.0.0.1:${app.http?.boundPort}`).toBe(base);
  return { app, base, admin, root };
}

// Every test file that imports this stops its instances after each test.
afterEach(async () => {
  for (const app of running.splice(0)) await app.stop();
});

export type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
export async function call(at: Instance, method: string, path: string, opts: { token?: string | null; body?: unknown; headers?: Record<string, string>; raw?: string } = {}) {
  const token = opts.token === undefined ? at.admin : opts.token;
  const res = await fetch(`${at.base}${path}`, {
    method,
    headers: {
      connection: 'close', ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}), ...opts.headers,
    },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : opts.raw !== undefined ? { body: opts.raw } : {}),
  });
  const text = await res.text();
  let json: Json | undefined;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  return { status: res.status, headers: res.headers, text, json: json as Json };
}

export const basic = (id: string, secret: string) => `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`;
export const form = { 'content-type': 'application/x-www-form-urlencoded' };
export const tokenFor = (at: Instance, id: string, secret: string, raw = 'grant_type=client_credentials') =>
  call(at, 'POST', '/oauth/token', { token: null, raw, headers: { ...form, authorization: basic(id, secret) } });
export const V1 = { 'a2a-version': '1.0' };
let rpcId = 0;
export const send = (at: Instance, text: string, token: string | null) => call(at, 'POST', '/a2a', {
  token, headers: V1, body: { jsonrpc: '2.0', id: ++rpcId, method: 'SendMessage', params: { message: { messageId: `m${++rpcId}`, role: 'ROLE_USER', parts: [{ text }] } } },
});

/** A signed registration made by hand: `key` signs for `cardUrl`. */
export function signedRegistration(identity: AgentIdentity, cardUrl: string, name = 'Agent-K', at = Math.floor(Date.now() / 1000)) {
  return { client_name: name, agent_card_url: cardUrl, agent_pubkey: identity.pubkey, signature: identity.sign(registerMessage(cardUrl, at)), signed_at: at };
}
export const newIdentity = () => new AgentIdentity(generateKeyPairSync('ed25519').privateKey);

export async function approvedClient(at: Instance): Promise<{ id: string; secret: string }> {
  const reg = await call(at, 'POST', '/oauth/register', { token: null, body: { client_name: 'agent-y' } });
  expect(reg.status).toBe(202);
  const ok = await call(at, 'POST', `/api/v2/a2a/connections/${reg.json.client_id}/approve`);
  expect(ok.status).toBe(200);
  return { id: reg.json.client_id as string, secret: ok.json.client_secret as string };
}
