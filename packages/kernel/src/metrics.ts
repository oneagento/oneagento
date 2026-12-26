import { monitorEventLoopDelay } from 'node:perf_hooks';
import { token } from './services.ts';
import { NOOP_TRACER } from './telemetry.ts';
import type { Span, SpanAttributes, Tracer } from './telemetry.ts';

export type Labels = Record<string, string | number | undefined>;
type Kind = 'counter' | 'gauge' | 'histogram';

/** Seconds. From a fast tool call to a long answer. */
const BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 300];
/** Label sets kept per metric. Past it new ones are added up under `other`, so nothing a caller sends can fill the memory. */
const MAX_SERIES = 500;

interface Series { labels: Labels; value: number; buckets?: number[]; count?: number }
interface Metric { kind: Kind; help: string; series: Map<string, Series> }

const escape = (v: string) => v.replaceAll('\\', '\\\\').replaceAll('\n', '\\n').replaceAll('"', '\\"');
const print = (labels: Labels) => {
  const parts = Object.entries(labels).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}="${escape(String(v))}"`);
  return parts.length ? `{${parts.join(',')}}` : '';
};

/**
 * Counts and timings of this process (ADR 0032), read by `GET /metrics` in the Prometheus text
 * format. Labels are names from the config or the code (a model, a tool, a route template), never
 * a user, a conversation or anything else a caller can make up.
 */
export class Metrics {
  private readonly metrics = new Map<string, Metric>();
  private readonly gauges = new Map<string, { help: string; read: () => GaugeReading | Promise<GaugeReading> }>();

  /** Adds to a counter. By custom its name ends in `_total`. */
  count(name: string, help: string, labels: Labels = {}, by = 1): void {
    this.series(name, 'counter', help, labels).value += by;
  }

  /** Records how long something took. By custom its name ends in `_seconds`. */
  observe(name: string, help: string, seconds: number, labels: Labels = {}): void {
    const s = this.series(name, 'histogram', help, labels);
    s.buckets ??= BUCKETS.map(() => 0);
    s.value += seconds;
    s.count = (s.count ?? 0) + 1;
    // Each bucket counts what is at or under it; adding them up is left to the output.
    const at = BUCKETS.findIndex((b) => seconds <= b);
    if (at >= 0) s.buckets[at] = (s.buckets[at] as number) + 1;
  }

  /** A value looked up when the metrics are read: one number, or several with labels. Returns a function that removes it. */
  gauge(name: string, help: string, read: () => GaugeReading | Promise<GaugeReading>): () => void {
    const entry = { help, read };
    this.gauges.set(name, entry);
    return () => {
      if (this.gauges.get(name) === entry) this.gauges.delete(name);
    };
  }

  private series(name: string, kind: Kind, help: string, labels: Labels): Series {
    let m = this.metrics.get(name);
    if (!m) this.metrics.set(name, (m = { kind, help, series: new Map() }));
    let key = print(labels);
    if (!m.series.has(key) && m.series.size >= MAX_SERIES) {
      labels = Object.fromEntries(Object.keys(labels).map((k) => [k, 'other']));
      key = print(labels);
    }
    let s = m.series.get(key);
    if (!s) m.series.set(key, (s = { labels, value: 0 }));
    return s;
  }

  /** Everything, in the Prometheus text format 0.0.4. A gauge that cannot be read is left out. */
  async render(): Promise<string> {
    const out: string[] = [];
    const head = (name: string, kind: Kind, help: string) => out.push(`# HELP ${name} ${help.replaceAll('\n', ' ')}`, `# TYPE ${name} ${kind}`);
    for (const [name, m] of [...this.metrics].sort(([a], [b]) => a.localeCompare(b))) {
      head(name, m.kind, m.help);
      for (const s of m.series.values()) {
        if (!s.buckets) {
          out.push(`${name}${print(s.labels)} ${s.value}`);
          continue;
        }
        let sum = 0;
        BUCKETS.forEach((b, i) => out.push(`${name}_bucket${print({ ...s.labels, le: b })} ${(sum += s.buckets?.[i] ?? 0)}`));
        out.push(`${name}_bucket${print({ ...s.labels, le: '+Inf' })} ${s.count}`, `${name}_sum${print(s.labels)} ${s.value}`, `${name}_count${print(s.labels)} ${s.count}`);
      }
    }
    for (const [name, g] of [...this.gauges].sort(([a], [b]) => a.localeCompare(b))) {
      try {
        const read = await g.read();
        // A total the system keeps for us (CPU time) is a counter that is only looked up here.
        head(name, name.endsWith('_total') ? 'counter' : 'gauge', g.help);
        for (const r of typeof read === 'number' ? [{ value: read }] : read) out.push(`${name}${print(r.labels ?? {})} ${r.value}`);
      } catch {
        // a source that is down must not take the others with it
      }
    }
    return `${out.join('\n')}\n`;
  }
}
export type GaugeReading = number | { labels?: Labels; value: number }[];

export const METRICS = token<Metrics>('metrics');

/** Memory, CPU and how long the event loop is held up. Returns a function that stops measuring. */
export function processMetrics(metrics: Metrics): () => void {
  const delay = monitorEventLoopDelay({ resolution: 20 });
  delay.enable();
  const started = Date.now() / 1000 - process.uptime();
  const off = [
    metrics.gauge('process_resident_memory_bytes', 'Resident memory.', () => process.memoryUsage.rss()),
    metrics.gauge('nodejs_heap_used_bytes', 'JavaScript heap in use.', () => process.memoryUsage().heapUsed),
    metrics.gauge('process_cpu_seconds_total', 'CPU time used.', () => { const c = process.cpuUsage(); return (c.user + c.system) / 1e6; }),
    metrics.gauge('process_start_time_seconds', 'When the process started (Unix time).', () => started),
    metrics.gauge('nodejs_eventloop_lag_p99_seconds', 'How long the event loop was held up (99th percentile) since the last read.', () => {
      const p99 = delay.percentile(99) / 1e9;
      delay.reset();
      return Number.isFinite(p99) ? p99 : 0;
    }),
  ];
  return () => {
    delay.disable();
    for (const f of off) f();
  };
}

/** `inbound:my-hook` counts as `inbound`: what follows the colon is a name somebody chose. */
const family = (v: unknown) => String(v ?? 'unknown').split(':')[0] as string;
const kindOf = (error: unknown) => (error === undefined ? undefined : typeof (error as { kind?: unknown } | null)?.kind === 'string' ? (error as { kind: string }).kind : 'error');

/**
 * Measures turns, model calls and tool calls from the spans the engine opens anyway, and passes
 * them on to `inner` (an exporter, or nothing). What a turn takes besides waiting for models and
 * tools is OneAgento's own: `agento_turn_overhead_seconds`.
 */
export function meteredTracer(metrics: Metrics, inner: Tracer = NOOP_TRACER, now: () => number = () => performance.now()): Tracer {
  /** Open turns by traceparent: how long at least one model or tool call was running. */
  const turns = new Map<string, { open: number; since: number; waited: number }>();
  return {
    startSpan(name, opts): Span {
      const span = inner.startSpan(name, opts);
      const started = now();
      const seen: SpanAttributes = { ...opts?.attributes };
      const what = seen['gen_ai.operation.name'];
      const turn = opts?.parent ? turns.get(opts.parent) : undefined;
      if (what === 'invoke_agent') turns.set(span.traceparent, { open: 0, since: 0, waited: 0 });
      else if (turn && turn.open++ === 0) turn.since = started;
      let ended = false;
      return {
        traceparent: span.traceparent,
        set(attributes) {
          Object.assign(seen, attributes);
          span.set(attributes);
        },
        end(error) {
          span.end(error);
          if (ended) return;
          ended = true;
          const at = now();
          const seconds = (at - started) / 1000;
          if (turn && --turn.open === 0) turn.waited += at - turn.since;
          if (what === 'invoke_agent') {
            const own = turns.get(span.traceparent);
            turns.delete(span.traceparent);
            const trigger = family(seen['agento.turn.trigger']);
            const status = String(seen['agento.turn.status'] ?? (error === undefined ? 'ok' : 'error'));
            metrics.count('agento_turns_total', 'Turns that ended, by what started them, how they ended and, for errors, why.', { trigger, status, ...(status === 'error' ? { reason: kindOf(error) ?? 'error' } : {}) });
            metrics.observe('agento_turn_duration_seconds', 'From the start of a turn to its end.', seconds, { trigger });
            if (own) metrics.observe('agento_turn_overhead_seconds', "A turn's time without waiting for models and tools: OneAgento's own.", Math.max(0, seconds - own.waited / 1000));
          } else if (what === 'chat') {
            const model = String(seen['gen_ai.response.model'] ?? seen['gen_ai.request.model'] ?? 'unknown');
            metrics.count('agento_model_calls_total', 'Model calls, retries and fallbacks included in one, by outcome (`ok` or the kind of error).', { model, outcome: kindOf(error) ?? 'ok' });
            metrics.observe('agento_model_call_duration_seconds', 'From the request to the end of the answer.', seconds, { model });
            const first = seen['agento.first_output_ms'];
            if (typeof first === 'number') metrics.observe('agento_model_first_output_seconds', "From the request to the first part of the answer: the model's and the network's share of the wait.", first / 1000, { model });
            for (const direction of ['input', 'output'] as const) {
              const n = seen[`gen_ai.usage.${direction}_tokens`];
              if (typeof n === 'number') metrics.count('agento_model_tokens_total', 'Tokens the provider counted.', { model, direction }, n);
            }
          } else if (what === 'execute_tool') {
            const tool = String(seen['gen_ai.tool.name'] ?? 'unknown');
            metrics.count('agento_tool_calls_total', 'Tool calls that ran, by outcome.', { tool, outcome: String(seen['agento.tool.status'] ?? (error === undefined ? 'ok' : 'error')) });
            metrics.observe('agento_tool_duration_seconds', 'How long tools ran.', seconds, { tool });
          }
        },
      };
    },
  };
}
