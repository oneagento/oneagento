import { z } from 'zod';
import { CONFIG, REDACTOR, SECRETS, meta } from '@oneagento/config';
import type { Feature } from '@oneagento/config';
import { TRACER } from '@oneagento/kernel';
import { OtlpExporter } from './exporter.ts';

export const OTEL_SECTION = 'otel';
interface OtelSection { endpoint: string; headers: Record<string, string>; service_name: string; sample_ratio: number }

/**
 * Sends a trace of every turn, with its model and tool calls, to an OpenTelemetry collector
 * (ADR 0032). Names, timings, token counts and ids go out; prompts, answers and tool
 * arguments never do.
 */
export function otelFeature(): Feature {
  return {
    name: 'otel',
    schema(registry) {
      registry.section(
        OTEL_SECTION,
        z
          .object({
            endpoint: z.string().default('').meta(meta({ description: 'OTLP over HTTP address of the collector, e.g. http://localhost:4318. Empty: the plugin does nothing.' })),
            headers: z.record(z.string(), z.string()).default({}).meta(meta({ description: 'Headers the collector wants, e.g. {authorization: "Bearer ${secret:OTEL_TOKEN}"}.' })),
            service_name: z.string().min(1).max(100).default('agento').meta(meta({ description: 'How this instance is named in the traces.' })),
            sample_ratio: z.number().min(0).max(1).default(1).meta(meta({ description: 'Share of traces that are sent: 1 = all, 0.1 = one in ten.' })),
          })
          .prefault({})
          .meta(meta({ impact: 'restart', mutableBy: 'operator' })),
      );
    },
    plugin: {
      name: 'otel',
      requires: ['engine'],
      setup(ctx) {
        const s = ctx.services;
        const c = s.get(CONFIG).get<OtelSection>(OTEL_SECTION);
        const say = (report: () => void) => {
          ctx.onCheck(report);
          ctx.onStart(report);
        };
        if (!c.endpoint) return say(() => ctx.diagnostics.disabled('otel.endpoint is not set; no traces are sent'));
        let host: string;
        try {
          const url = new URL(c.endpoint);
          if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('not http');
          host = url.host;
        } catch {
          return say(() => ctx.diagnostics.degraded('otel.endpoint is not an http or https address; no traces are sent', { fix: { kind: 'config', path: 'otel.endpoint', hint: 'e.g. http://localhost:4318' } }));
        }
        const missing: string[] = [];
        const headers: Record<string, string> = {};
        for (const [name, raw] of Object.entries(c.headers)) {
          const r = s.get(SECRETS).interpolate(raw);
          missing.push(...r.missing);
          headers[name] = r.value;
        }
        if (missing.length) return say(() => ctx.diagnostics.degraded(`otel.headers refer to ${missing.join(', ')}, which is not set; no traces are sent`, { fix: { kind: 'config', path: 'otel.headers', hint: `agento secrets set ${missing[0] ?? 'NAME'} <value>` } }));

        const fine = () => ctx.diagnostics.ok(`traces go to ${host}${c.sample_ratio < 1 ? ` (${Math.round(c.sample_ratio * 100)} % of them)` : ''}`);
        let down = false;
        const redactor = s.tryGet(REDACTOR);
        const exporter = new OtlpExporter({
          endpoint: c.endpoint, headers, serviceName: c.service_name, sampleRatio: c.sample_ratio,
          redact: redactor ? (t) => redactor.text(t) : undefined,
          onResult: (problem) => {
            if (problem) {
              if (!down) ctx.logger.warn('traces could not be sent', { collector: host, problem });
              ctx.diagnostics.degraded(`${problem} (${host}); turns are not affected`, { fix: { kind: 'network', path: 'otel.endpoint', hint: 'check that the collector runs and takes OTLP over HTTP' } });
            } else if (down) fine();
            down = problem !== undefined;
          },
        });
        s.provideValue(TRACER, exporter);
        say(fine);
        ctx.onStop(() => exporter.stop());
      },
    },
  };
}
