import { z } from 'zod';
import { CLOCK, CONFIG, REDACTOR, SECRETS, meta } from '@oneagento/config';
import type { Feature } from '@oneagento/config';
import { OUTBOUND } from '@oneagento/auth';
import { token } from '@oneagento/kernel';
import { DB, HOUSEKEEPERS, MEDIA, ModelLimitsRepo } from '@oneagento/store';
import { eraseCaptures, pruneCaptures, writeCapture } from './capture.ts';
import { ModelInfoService } from './model-info.ts';
import { ModelCatalog } from './catalog.ts';
import { Gateway } from './gateway.ts';
import type { CallRecord } from './gateway.ts';
import { BUILTIN_PROVIDERS, LLM_PROVIDERS, registerLlmSchema } from './providers.ts';

export const LLM = token<Gateway>('llm');
export const MODEL_INFO = token<ModelInfoService>('model-info');
export const MODEL_CATALOG = token<ModelCatalog>('model-catalog');

export interface LlmFeatureOptions {
  /** Positions that must resolve for the instance to be fully working. */
  requiredPositions?: string[];
  onCall?: (record: CallRecord) => void;
  fetch?: typeof fetch;
  /** Folder for request/response dumps when `llm.debug_capture` is on. */
  captureDir?: string;
}

function captureLimits(config: { get<T>(path: string): T }, now: number) {
  return { maxBytes: (config.get<number>('llm.debug_capture_max_mb') ?? 50) * 1024 * 1024, maxAgeMs: (config.get<number>('llm.debug_capture_hours') ?? 24) * 3_600_000, now };
}

/**
 * Models are optional at boot: with none configured the instance still starts, and the
 * `llm` component says what to add. Fixing config at runtime clears the warning.
 */
export function llmFeature(options: LlmFeatureOptions = {}): Feature {
  return {
    name: 'llm',
    schema(registry) {
      registerLlmSchema(registry);
      registry.section(
        'llm',
        z
          .object({
            retry: z
              .object({
                enabled: z.boolean().default(true).meta(meta({ description: 'Retry transient provider failures (rate limits, 5xx, network) before giving up or falling back.' })),
                max_attempts: z.number().int().min(1).max(10).default(3).meta(meta({ description: 'Attempts per model, the first included.' })),
                backoff_seconds: z.array(z.number().min(0)).default([]).meta(meta({ description: 'Waits between attempts, by attempt (the last repeats). Empty: 1 s doubling, with jitter. A provider\'s Retry-After always wins.' })),
              })
              .prefault({})
              .meta(meta({ impact: 'live' })),
            timeout_seconds: z.number().positive().default(120).meta(meta({ impact: 'live', description: 'Seconds a chat call waits for the model to start answering, or between two parts of its answer, before it is given up as a network failure (retried while nothing was produced). A long answer that keeps streaming is never cut. models[].params.timeout_seconds overrides it per model.' })),
            circuit_breaker: z
              .object({
                failures: z.number().int().min(0).default(5).meta(meta({ description: 'Transient failures in a row (rate limits, 5xx, network) after which a provider is not called for cooldown_seconds; its models fall back at once. 0 = off.' })),
                cooldown_seconds: z.number().positive().default(30).meta(meta({ description: 'How long a failing provider is skipped; then one call tests it again.' })),
              })
              .prefault({})
              .meta(meta({ impact: 'live' })),
            max_images: z.number().int().min(0).max(50).default(4).meta(meta({ impact: 'live', description: 'Images a vision model is shown per call: the newest ones in the conversation (sent or read with read_image). Older ones stay as a line naming the file. 0 = never send pictures.' })),
            debug_capture: z.boolean().default(false).meta(meta({ impact: 'live', description: 'Write every model request and its usage to logs/llm. For debugging; the files contain conversation content. A warning shows while it is on.' })),
            debug_capture_max_mb: z.number().positive().default(50).meta(meta({ impact: 'live', description: 'Capture files kept in total; the oldest go first.' })),
            debug_capture_hours: z.number().positive().default(24).meta(meta({ impact: 'live', description: 'Capture files older than this are deleted.' })),
            windows: z
              .object({
                default_tokens: z.number().int().positive().default(32_000).meta(meta({ description: 'Context window assumed for a model nothing else knows about.' })),
                discovery: z.boolean().default(true).meta(meta({ description: "Ask providers for their models' context windows (for models without context_window)." })),
                discovery_ttl_hours: z.number().positive().default(168).meta(meta({ description: 'How long a discovered window is trusted before the provider is asked again.' })),
                ollama_context_length: z.number().int().min(512).default(4096).meta(meta({ description: 'A local Ollama runs each model with its own context (set by its memory, OLLAMA_CONTEXT_LENGTH or the app) and cuts longer prompts silently. Until /api/ps reports it for a loaded model, this is assumed. Set models[].context_window to your server\'s value to skip the guess.' })),
                discovery_timeout_seconds: z.number().positive().default(3).meta(meta({ description: 'How long to wait for a provider\'s answer about its models.' })),
              })
              .prefault({}),
          })
          .prefault({})
          .meta(meta({ mutableBy: 'operator' })),
      );
    },
    plugin: {
      name: 'llm',
      setup(ctx) {
        let captured = 0;
        for (const d of BUILTIN_PROVIDERS) ctx.register(LLM_PROVIDERS, d.type, d);
        ctx.services.provide(MODEL_INFO, (services) =>
          new ModelInfoService({
            config: services.get(CONFIG), secrets: services.get(SECRETS), clock: services.get(CLOCK), logger: ctx.logger, fetch: options.fetch, outbound: () => services.tryGet(OUTBOUND),
            store: services.has(DB) ? new ModelLimitsRepo(services.get(DB)) : undefined,
          }),
        );
        ctx.services.provide(MODEL_CATALOG, (services) => new ModelCatalog({ secrets: services.get(SECRETS), clock: services.get(CLOCK), fetch: options.fetch }));
        // Discovery never holds up the start.
        ctx.onStart(() => void ctx.services.get(MODEL_INFO).warm().catch(() => undefined));
        ctx.services.provide(LLM, (services) =>
          new Gateway({
            config: services.get(CONFIG),
            secrets: services.get(SECRETS),
            providers: ctx.registry(LLM_PROVIDERS),
            clock: services.get(CLOCK),
            media: (id) => services.tryGet(MEDIA)?.bytes(id) ?? Promise.resolve(undefined),
            retryPolicy: () => {
              const r = services.get(CONFIG).get<{ enabled: boolean; max_attempts: number; backoff_seconds: number[] } | undefined>('llm.retry');
              return r ? { enabled: r.enabled, maxAttempts: r.max_attempts, ...(r.backoff_seconds.length ? { backoffMs: r.backoff_seconds.map((s) => s * 1000) } : {}) } : {};
            },
            breaker: () => {
              const b = services.get(CONFIG).get<{ failures: number; cooldown_seconds: number } | undefined>('llm.circuit_breaker');
              return { failures: b?.failures ?? 0, cooldownMs: (b?.cooldown_seconds ?? 30) * 1000 };
            },
            onCall: (record) => {
              options.onCall?.(record);
              // A provider that says how big its window is teaches us (only ever smaller).
              if (record.error?.kind === 'context_overflow' && record.error.limitTokens) void services.get(MODEL_INFO).learn(record.modelId, record.error.limitTokens, 'context overflow reported by the provider');
              if (!options.captureDir || !services.get(CONFIG).get<boolean>('llm.debug_capture')) return;
              const stamp = new Date(services.get(CLOCK).now()).toISOString().replace(/[:.]/g, '-');
              const name = `${record.sessionId ?? 'no-session'}_${stamp}_${++captured}.json`;
              const body = JSON.stringify(record, null, 2);
              const redactor = services.tryGet(REDACTOR);
              writeCapture(options.captureDir, name, redactor ? redactor.text(body) : body);
              pruneCaptures(options.captureDir, captureLimits(services.get(CONFIG), services.get(CLOCK).now()));
            },
            fetch: options.fetch,
            outbound: () => services.tryGet(OUTBOUND),
          }),
        );
        const check = () => {
          const gateway = ctx.services.get(LLM);
          const problems = gateway.problems(options.requiredPositions ?? ['agent']);
          if (problems.length === 0) ctx.diagnostics.ok(`model for 'agent': ${gateway.modelIdFor('agent')}`);
          else {
            // Nothing registered yet is a fresh instance, not a fault.
            const fresh = problems.length === 1 && !(ctx.services.get(CONFIG).get<unknown[] | undefined>('models') ?? []).length;
            // One problem is the summary itself; a detail would only repeat it.
            ctx.diagnostics[fresh ? 'notice' : 'degraded'](problems.length === 1 ? `${problems[0]?.path}: ${problems[0]?.message}` : `${problems.length} model configuration problems`, {
              ...(problems.length > 1 ? { detail: problems.map((p) => `${p.path}: ${p.message}`).join('\n') } : {}),
              fix: { kind: 'config', path: 'models', hint: 'run `agento setup`, or register a provider and a model in agento.yaml (providers:, models:, positions:)' },
            });
          }
        };
        ctx.onCheck(check);
        // Capture files go with their conversation, and age out on the retention sweep too.
        const captureDir = options.captureDir;
        if (captureDir) {
          ctx.register(HOUSEKEEPERS, 'llm-capture', {
            eraseSession: (sessionId) => Promise.resolve(eraseCaptures(captureDir, sessionId)),
            sweep: (now) => Promise.resolve(pruneCaptures(captureDir, captureLimits(ctx.services.get(CONFIG), now))),
          });
        }
        ctx.onStart(() => {
          const config = ctx.services.get(CONFIG);
          for (const section of ['providers', 'models', 'positions']) config.subscribe(section, check);
        });
      },
    },
  };
}

