import { describe, expect, it } from 'vitest';
import { Metrics, childTraceparent, meteredTracer } from '../src/index.ts';

describe('Metrics', () => {
  it('writes the Prometheus text format: counters, cumulative buckets, gauges, escaped labels', async () => {
    const m = new Metrics();
    m.count('a_total', 'Things.', { kind: 'x"y\\z\nw' });
    m.count('a_total', 'Things.', { kind: 'x"y\\z\nw' }, 2);
    m.observe('t_seconds', 'Time.', 0.02);
    m.observe('t_seconds', 'Time.', 3);
    m.observe('t_seconds', 'Time.', 9999);
    m.gauge('g', 'Now.', () => [{ labels: { p: 'a' }, value: 1 }, { value: 2 }]);
    const text = await m.render();
    expect(text).toContain('# HELP a_total Things.\n# TYPE a_total counter\na_total{kind="x\\"y\\\\z\\nw"} 3\n');
    expect(text).toContain('# TYPE t_seconds histogram\nt_seconds_bucket{le="0.005"} 0\nt_seconds_bucket{le="0.01"} 0\nt_seconds_bucket{le="0.025"} 1\n');
    expect(text).toContain('t_seconds_bucket{le="2.5"} 1\nt_seconds_bucket{le="5"} 2\n');
    expect(text).toContain('t_seconds_bucket{le="300"} 2\nt_seconds_bucket{le="+Inf"} 3\n');
    expect(text).toMatch(/t_seconds_sum 10002\.02\nt_seconds_count 3\n/);
    expect(text).toContain('# TYPE g gauge\ng{p="a"} 1\ng 2\n');
    expect(text.endsWith('\n')).toBe(true);
    for (const line of text.trimEnd().split('\n')) expect(line).toMatch(/^(# (HELP|TYPE) \w+ .+|\w+(\{(\w+="([^"\\]|\\.)*",?)+\})? -?[\d.e+]+)$/);
  });

  it('a gauge that fails is left out, and one that was replaced is not removed by the first owner', async () => {
    const m = new Metrics();
    m.gauge('bad', 'x', () => { throw new Error('down'); });
    m.gauge('slow', 'x', () => Promise.reject(new Error('down')));
    const off = m.gauge('good', 'x', () => 1);
    m.gauge('good', 'x', () => 2);
    off();
    expect(await m.render()).toBe('# HELP good x\n# TYPE good gauge\ngood 2\n');
  });

  it('keeps a bounded number of label sets; the rest is added up under other', async () => {
    const m = new Metrics();
    for (let i = 0; i < 2000; i++) m.count('c_total', 'x', { who: `v${i}` });
    const lines = (await m.render()).split('\n').filter((l) => l.startsWith('c_total'));
    expect(lines).toHaveLength(501);
    expect(lines.at(-1)).toBe('c_total{who="other"} 1500');
  });
});

describe('meteredTracer', () => {
  it("separates a turn's own time from waiting, also when tools run side by side", async () => {
    const m = new Metrics();
    let at = 0;
    const passed: string[] = [];
    const t = meteredTracer(m, { startSpan: (name, o) => ({ traceparent: childTraceparent(o?.parent), set: () => undefined, end: () => void passed.push(name) }) }, () => at);
    const turn = t.startSpan('invoke_agent a', { attributes: { 'gen_ai.operation.name': 'invoke_agent', 'agento.turn.trigger': 'inbound:secret-hook-name' } });
    at = 100;
    const chat = t.startSpan('chat m', { parent: turn.traceparent, attributes: { 'gen_ai.operation.name': 'chat', 'gen_ai.request.model': 'm' } });
    at = 1100;
    chat.set({ 'gen_ai.usage.input_tokens': 7, 'gen_ai.usage.output_tokens': 3, 'agento.first_output_ms': 400 });
    chat.end();
    const tool = (name: string) => t.startSpan(`execute_tool ${name}`, { parent: turn.traceparent, attributes: { 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': name } });
    const [a, b] = [tool('a'), tool('b')];
    at = 2100;
    a.end();
    at = 3100;
    b.set({ 'agento.tool.status': 'error' });
    b.end(new Error('x'));
    b.end();
    at = 3300;
    turn.set({ 'agento.turn.status': 'error' });
    turn.end(Object.assign(new Error('x'), { kind: 'rate_limit' }));
    const text = await m.render();
    // 3.3 s in all; the model took 1 s and the two tools 2 s together: 0.3 s is left.
    expect(text).toMatch(/agento_turn_overhead_seconds_sum 0\.2999|agento_turn_overhead_seconds_sum 0\.3/);
    expect(text).toContain('agento_turns_total{trigger="inbound",status="error",reason="rate_limit"} 1');
    expect(text).toContain('agento_model_tokens_total{model="m",direction="input"} 7');
    expect(text).toContain('agento_model_first_output_seconds_sum{model="m"} 0.4');
    expect(text).toContain('agento_tool_calls_total{tool="b",outcome="error"} 1');
    expect(text).not.toContain('secret-hook-name');
    expect(passed).toEqual(['chat m', 'execute_tool a', 'execute_tool b', 'execute_tool b', 'invoke_agent a']);
  });
});
