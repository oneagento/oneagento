/** `/metrics` and trace export through a whole instance (P8-05 part 3, spec 17 ISS-112). */
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { DIAGNOSTICS } from '@oneagento/kernel';
import { otelFeature } from '@oneagento/otel';
import { boot, call } from './a2a-harness.ts';
import type { Instance } from './a2a-harness.ts';

let collector: Server | undefined;
afterEach(async () => {
  collector?.closeAllConnections();
  await new Promise<void>((r) => (collector ? collector.close(() => r()) : r()));
  collector = undefined;
});
const metrics = async (at: Instance) => (await call(at, 'GET', '/metrics')).text;

describe('GET /metrics', () => {
  it('counts what happened, for operators only, and names no user, conversation or text', async () => {
    const at = await boot('', [{ toolCalls: [{ name: 'get_current_time', args: {} }] }, { text: 'private answer' }, { error: 'rate_limit', message: 'slow down' }], {
      a2a: false, yaml: 'auth:\n  authenticators:\n    - {type: operator_token, role: operator}\n    - {type: api_key}\n  roles:\n    chatter: {scopes: ["chat:send", "sessions:own"], rate_per_minute: 1}\n',
    });
    const first = await call(at, 'POST', '/api/v2/messages', { body: { text: 'private question', wait: true } });
    await call(at, 'POST', `/api/v2/sessions/${first.json.sessionId}/messages`, { body: { text: 'again', wait: true } });
    const key = (await call(at, 'POST', '/api/v2/auth/api-keys', { body: { name: 'c', role: 'chatter' } })).json.token as string;
    expect((await call(at, 'GET', '/metrics', { token: null })).status).toBe(401);
    expect((await call(at, 'GET', '/metrics', { token: key })).status).toBe(403);
    await call(at, 'POST', '/api/v2/messages', { token: key, body: { text: 'x' } });
    expect((await call(at, 'POST', '/api/v2/messages', { token: key, body: { text: 'x' } })).status).toBe(429);
    const res = await call(at, 'GET', '/metrics');
    expect(res.headers.get('content-type')).toBe('text/plain; version=0.0.4; charset=utf-8');
    for (const line of ['agento_turns_total{trigger="human",status="ok"} 1', 'agento_turns_total{trigger="human",status="error",reason="rate_limit"} 1', 'agento_tool_calls_total{tool="get_current_time",outcome="ok"} 1',
      'agento_messages_refused_total{reason="rate_limited"} 1', 'agento_http_requests_total{method="POST",route="/api/v2/sessions/:sessionId/messages",status="200"} 1', 'agento_component_problem{component="store"} 0']) expect(res.text).toContain(`${line}\n`);
    expect(res.text).toMatch(/agento_turn_overhead_seconds_count [2-4]\n/);
    for (const secret of ['private', String(first.json.sessionId), 'ses_', key, 'owner']) expect(res.text).not.toContain(secret);
  });

  it('can be turned off, and paths that do not exist make no series of their own', async () => {
    const at = await boot('', [], { a2a: false });
    for (const p of ['/nope/1', '/nope/2', '/api/v2/sessions/ses_x']) await call(at, 'GET', p);
    const text = await metrics(at);
    expect(text).not.toMatch(/nope|ses_x/);
    expect(text).toMatch(/agento_http_requests_total\{method="GET",route="[^"/]*\*?",status="404"\} 2/);
    at.app.config.patch([{ path: 'server.metrics', value: false }], { kind: 'operator', id: 't' });
    expect((await call(at, 'GET', '/metrics')).status).toBe(404);
  });
});

describe('@oneagento/otel', () => {
  it('sends one trace per turn with its model and tool calls, and no texts', async () => {
    const bodies: string[] = [];
    collector = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += String(c)));
      req.on('end', () => { bodies.push(body); res.end('{}'); });
    });
    await new Promise<void>((r) => collector?.listen(0, '127.0.0.1', r));
    const at = await boot('', [{ toolCalls: [{ name: 'get_current_time', args: {} }] }, { text: 'private answer' }], { a2a: false, features: [otelFeature()], yaml: `otel: {endpoint: "http://127.0.0.1:${(collector.address() as { port: number }).port}", service_name: test-agent}\n` });
    expect(at.app.kernel.services.get(DIAGNOSTICS).get('plugin:otel')).toMatchObject({ status: 'ok' });
    await call(at, 'POST', '/api/v2/messages', { body: { text: 'private question', wait: true } });
    // Metrics are kept beside the exporter.
    expect(await metrics(at)).toContain('agento_turns_total{trigger="human",status="ok"} 1');
    await at.app.stop(); // sends what is left
    const spans = bodies.flatMap((b) => (JSON.parse(b) as { resourceSpans: { scopeSpans: { spans: { name: string; traceId: string; spanId: string; parentSpanId?: string }[] }[] }[] }).resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans)));
    expect(spans.map((s) => s.name.split(' ')[0]).sort()).toEqual(['chat', 'chat', 'execute_tool', 'invoke_agent']);
    const turn = spans.find((s) => s.name.startsWith('invoke_agent'));
    expect(spans.filter((s) => s !== turn).every((s) => s.traceId === turn?.traceId && s.parentSpanId === turn.spanId)).toBe(true);
    expect(bodies.join()).toContain('test-agent');
    expect(bodies.join()).not.toContain('private');
  });

  it('says what is wrong with its settings and leaves the agent alone', async () => {
    for (const [yaml, status, text] of [['', 'disabled', 'not set'], ['otel: {endpoint: "ftp://x"}\n', 'degraded', 'not an http'], ['otel: {endpoint: "http://127.0.0.1:1", headers: {authorization: "Bearer ${secret:OTEL_TEST_MISSING}"}}\n', 'degraded', 'OTEL_TEST_MISSING']] as const) {
      const at = await boot('', [{ text: 'hello' }], { a2a: false, features: [otelFeature()], yaml });
      expect(at.app.kernel.services.get(DIAGNOSTICS).get('plugin:otel')).toMatchObject({ status, summary: expect.stringContaining(text) });
      expect((await call(at, 'POST', '/api/v2/messages', { body: { text: 'hi', wait: true } })).json.text).toBe('hello');
    }
  });
});
