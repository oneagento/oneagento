import { childTraceparent, describeError } from '@oneagento/kernel';
import type { SpanAttributes, Tracer } from '@oneagento/kernel';

export interface ExporterOptions {
  /** Base address of the collector; `/v1/traces` is added unless it is there already. */
  endpoint: string;
  headers: Record<string, string>;
  serviceName: string;
  /** Share of traces that are sent, 0 to 1. A trace is sent whole or not at all. */
  sampleRatio: number;
  flushMs?: number;
  timeoutMs?: number;
  /** Masks secrets in texts (error messages). */
  redact?: (text: string) => string;
  /** After every attempt: undefined when it worked. */
  onResult?: (problem?: string) => void;
  fetch?: typeof fetch;
}

/** Spans waiting to be sent. Past it the newest are dropped: a collector that is down must not fill the memory. */
const MAX_QUEUE = 4096;
const MAX_BATCH = 512;
const STATUS_ERROR = 2;
const KIND = { internal: 1, client: 3 } as const;

const value = (v: string | number | boolean) =>
  typeof v === 'string' ? { stringValue: v } : typeof v === 'boolean' ? { boolValue: v } : Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v };
const attributes = (a: SpanAttributes) => Object.entries(a).flatMap(([key, v]) => (v === undefined ? [] : [{ key, value: value(v) }]));
const nanos = (ms: number) => `${BigInt(Math.round(ms * 1000))}000`;

/**
 * Sends spans to an OpenTelemetry collector as OTLP over HTTP in its JSON form (ADR 0032). Spans are
 * sent in batches in the background; a turn never waits for the collector.
 */
export class OtlpExporter implements Tracer {
  dropped = 0;
  private readonly o: ExporterOptions;
  private readonly url: string;
  private queue: unknown[] = [];
  private timer?: NodeJS.Timeout;
  private sending?: Promise<void>;
  private stopped = false;

  constructor(options: ExporterOptions) {
    this.o = options;
    const base = options.endpoint.replace(/\/+$/, '');
    this.url = base.endsWith('/v1/traces') ? base : `${base}/v1/traces`;
  }

  startSpan(name: string, opts: { attributes?: SpanAttributes; parent?: string } = {}) {
    const traceparent = childTraceparent(opts.parent);
    const [, traceId = '', spanId = ''] = traceparent.split('-');
    const parentId = opts.parent?.split('-')[1] === traceId ? opts.parent.split('-')[2] : undefined;
    // Decided by the trace id, so every span of a trace, here and in other services, falls the same way.
    const sampled = Number.parseInt(traceId.slice(-8), 16) / 0x1_0000_0000 < this.o.sampleRatio;
    const started = Date.now();
    const clock = performance.now();
    const seen: SpanAttributes = { ...opts.attributes };
    let ended = false;
    return {
      traceparent,
      set: (more: SpanAttributes) => void Object.assign(seen, more),
      end: (error?: unknown) => {
        if (ended || !sampled) return;
        ended = true;
        const text = error === undefined ? undefined : describeError(error).slice(0, 300);
        this.add({
          traceId, spanId, ...(parentId ? { parentSpanId: parentId } : {}), name, kind: seen['gen_ai.operation.name'] === 'chat' ? KIND.client : KIND.internal,
          startTimeUnixNano: nanos(started), endTimeUnixNano: nanos(started + performance.now() - clock), attributes: attributes(seen),
          ...(text === undefined ? {} : { status: { code: STATUS_ERROR, message: this.o.redact ? this.o.redact(text) : text } }),
        });
      },
    };
  }

  private add(span: unknown): void {
    if (this.stopped) return;
    if (this.queue.length >= MAX_QUEUE) {
      this.dropped++;
      return;
    }
    this.queue.push(span);
    if (this.queue.length >= MAX_BATCH) void this.flush();
    else if (!this.timer) {
      this.timer = setTimeout(() => void this.flush(), this.o.flushMs ?? 5000);
      this.timer.unref();
    }
  }

  /** Sends what is waiting. After a failure the spans stay for the next try, a little later. */
  flush(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.sending ??= this.send().finally(() => {
      this.sending = undefined;
      if (this.queue.length && !this.timer && !this.stopped) {
        this.timer = setTimeout(() => void this.flush(), this.o.flushMs ?? 5000);
        this.timer.unref();
      }
    });
    return this.sending;
  }

  private async send(): Promise<void> {
    while (this.queue.length) {
      const batch = this.queue.slice(0, MAX_BATCH);
      const problem = await this.post(batch);
      this.o.onResult?.(problem?.text);
      if (problem?.retry) return;
      // Sent, or refused for good: sending the same again would be refused again.
      this.queue = this.queue.slice(batch.length);
    }
  }

  private async post(spans: unknown[]): Promise<{ text: string; retry: boolean } | undefined> {
    const body = {
      resourceSpans: [{
        resource: { attributes: attributes({ 'service.name': this.o.serviceName }) },
        scopeSpans: [{ scope: { name: '@oneagento/otel' }, spans }],
      }],
    };
    try {
      const res = await (this.o.fetch ?? fetch)(this.url, {
        method: 'POST', headers: { 'content-type': 'application/json', ...this.o.headers }, body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(this.o.timeoutMs ?? 10_000),
      });
      await res.body?.cancel();
      if (res.ok) return undefined;
      return { text: `the collector answered HTTP ${res.status}`, retry: res.status === 429 || res.status >= 500 };
    } catch (err) {
      const cause = (err as { cause?: { code?: string } } | null)?.cause?.code;
      return { text: `the collector could not be reached: ${cause ?? describeError(err)}`, retry: true };
    }
  }

  /** Sends what is left, for at most `budgetMs`. */
  async stop(budgetMs = 2000): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    await Promise.race([this.flush().then(() => this.flush()), new Promise((r) => setTimeout(r, budgetMs).unref())]);
  }
}
