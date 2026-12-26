import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { OtlpExporter } from '../src/index.ts';

interface SpanOut { traceId: string; spanId: string; parentSpanId?: string; name: string; kind: number; startTimeUnixNano: string; endTimeUnixNano: string; attributes: { key: string; value: Record<string, unknown> }[]; status?: { code: number; message: string } }
let server: Server | undefined;
let exporter: OtlpExporter | undefined;
afterEach(async () => {
  await exporter?.stop(50);
  server?.closeAllConnections();
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  server = undefined;
});

async function collector(answers: number[] = []) {
  const got: { path: string; auth?: string; spans: SpanOut[]; service?: unknown }[] = [];
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += String(c)));
    req.on('end', () => {
      const [r] = (JSON.parse(body) as { resourceSpans: { resource: { attributes: { key: string; value: unknown }[] }; scopeSpans: { spans: SpanOut[] }[] }[] }).resourceSpans;
      const status = answers.shift() ?? 200;
      got.push({ path: req.url ?? '', auth: req.headers.authorization, spans: r?.scopeSpans[0]?.spans ?? [], service: r?.resource.attributes[0]?.value });
      res.writeHead(status).end('{}');
    });
  });
  await new Promise<void>((r) => server?.listen(0, '127.0.0.1', r));
  return { got, url: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
}

describe('OtlpExporter', () => {
  it('sends spans as OTLP JSON: ids, parents, times, typed attributes, masked errors', async () => {
    const { got, url } = await collector();
    exporter = new OtlpExporter({ endpoint: `${url}/`, headers: { authorization: 'Bearer t' }, serviceName: 'mine', sampleRatio: 1, redact: (t) => t.replace('KEY', '***') });
    const turn = exporter.startSpan('invoke_agent a', { attributes: { 'gen_ai.operation.name': 'invoke_agent', skipped: undefined } });
    const chat = exporter.startSpan('chat m', { parent: turn.traceparent, attributes: { 'gen_ai.operation.name': 'chat' } });
    chat.set({ n: 5, x: 0.5, ok: true });
    chat.end(new Error('refused KEY'));
    chat.end();
    turn.end();
    await exporter.flush();
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ path: '/v1/traces', auth: 'Bearer t', service: { stringValue: 'mine' } });
    const [c, t] = got[0]?.spans as [SpanOut, SpanOut];
    expect(c).toMatchObject({ name: 'chat m', kind: 3, parentSpanId: t.spanId, traceId: t.traceId, status: { code: 2, message: 'refused ***' } });
    expect(c.attributes).toEqual([{ key: 'gen_ai.operation.name', value: { stringValue: 'chat' } }, { key: 'n', value: { intValue: '5' } }, { key: 'x', value: { doubleValue: 0.5 } }, { key: 'ok', value: { boolValue: true } }]);
    expect(t.parentSpanId).toBeUndefined();
    expect(t.attributes).toHaveLength(1);
    expect(t.startTimeUnixNano).toMatch(/^\d{19}$/);
    expect(BigInt(t.endTimeUnixNano) >= BigInt(t.startTimeUnixNano)).toBe(true);
  });

  it('keeps spans while the collector is down and sends them later; gives up on ones it refuses for good', async () => {
    const { got, url } = await collector([503, 200, 400, 200]);
    const told: (string | undefined)[] = [];
    exporter = new OtlpExporter({ endpoint: url, headers: {}, serviceName: 's', sampleRatio: 1, flushMs: 60_000, onResult: (p) => void told.push(p) });
    exporter.startSpan('one').end();
    await exporter.flush();
    await exporter.flush();
    exporter.startSpan('two').end();
    await exporter.flush();
    exporter.startSpan('three').end();
    await exporter.flush();
    expect(got.map((g) => g.spans.map((s) => s.name))).toEqual([['one'], ['one'], ['two'], ['three']]);
    expect(told).toEqual(['the collector answered HTTP 503', undefined, 'the collector answered HTTP 400', undefined]);
  });

  it('never grows without end, and stopping does not wait for a dead collector', async () => {
    exporter = new OtlpExporter({ endpoint: 'http://collector.invalid', headers: {}, serviceName: 's', sampleRatio: 1, flushMs: 60_000, fetch: () => new Promise(() => undefined) });
    for (let i = 0; i < 5000; i++) exporter.startSpan('x').end();
    expect(exporter.dropped).toBe(5000 - 4096);
    const at = Date.now();
    await exporter.stop(60);
    expect(Date.now() - at).toBeLessThan(1000);
  });

  it('samples whole traces', async () => {
    const { got, url } = await collector();
    exporter = new OtlpExporter({ endpoint: url, headers: {}, serviceName: 's', sampleRatio: 0.5, flushMs: 60_000 });
    for (let i = 0; i < 200; i++) {
      const root = exporter.startSpan('root');
      exporter.startSpan('child', { parent: root.traceparent }).end();
      root.end();
    }
    await exporter.flush();
    const spans = got.flatMap((g) => g.spans);
    const byTrace = new Map<string, SpanOut[]>();
    for (const s of spans) byTrace.set(s.traceId, [...(byTrace.get(s.traceId) ?? []), s]);
    expect(byTrace.size).toBeGreaterThan(60);
    expect(byTrace.size).toBeLessThan(140);
    expect([...byTrace.values()].every((s) => s.length === 2)).toBe(true);
  });
});
