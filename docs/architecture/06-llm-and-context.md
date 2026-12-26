# 06 — LLM gateway, model registry, context management

Status: **BUILT** (design; ADRs override it) · Principles: P1, P3, P12 · Replaces: spec 05 structure.

## 1. Model registry and positions

One generic registry for every model kind (spec 03 note 4, spec 05 note 6):

```yaml
providers:                       # connection definitions, reused by many models
  - id: ollama-local
    type: ollama                 # provider descriptor name
    base_url: http://localhost:11434
  - id: openai
    type: openai
    api_key: ${secret:OPENAI_API_KEY}
models:
  - { id: primary,  kind: chat,      provider: ollama-local, model: qwen3:32b, params: {temperature: 0} }
  - { id: fast,     kind: chat,      provider: openai,       model: gpt-5-mini }
  - { id: embed,    kind: embedding, provider: ollama-local, model: nomic-embed-text }
  - { id: img,      kind: image,     provider: openai,       model: gpt-image-1 }
positions:                       # role bindings, extensible (any consumer may define one)
  agent: primary
  summarizer: fast
  heartbeat: fast
  embedding: embed
  image_gen: img
```

- Per-entry secrets via `${secret:…}` references (two entries of one provider may differ —
  spec 03 Q9).
- Unknown `type` with a `base_url` → treated as OpenAI-compatible with a diagnostic note
  (spec 05 Q8).
- Positions are resolved **per model call** from the current config snapshot. A session pin
  (`modelOverride`) or AgentSpec `model.id` wins over the position. Changing a position's
  default therefore affects unpinned running sessions at their next call (spec 05 Q3 →
  documented behaviour).
- Clients cached by content hash of the resolved entry (no manual invalidation).
- Image models (`kind: image`) are called through `Gateway.generateImage`. Each provider
  descriptor says how it makes images: the OpenAI Images API, a generic JSON POST (OpenRouter,
  or any model with `params.endpoint`), or an AI SDK image model (Gemini, Bedrock). See
  ADR 0021.
- Video models (`kind: video`) are jobs: `Gateway.submitVideo`, `pollVideo` and
  `downloadVideo`, with OpenRouter's video API built in and a generic job API for any model
  with `params.endpoint`. The video tools run them as `provider_job` pending calls. See
  ADR 0022.
- Speech models: `kind: transcription` (`Gateway.transcribe`: the provider's
  `/audio/transcriptions`, or a chat model that hears audio with `params.api: chat`) and
  `kind: speech` (`Gateway.speak`, `/audio/speech`). Built in for openai, openrouter, groq and
  openai-compatible; any other provider needs `params.endpoint`. Each target says which audio
  types it takes; the audio plugin converts others with ffmpeg. See ADR 0023.

## 2. LlmGateway

```ts
interface LlmGateway {
  stream(req: ChatRequest): AsyncIterable<ChatChunk> & { result: Promise<ChatResult> };
  generate(req: ChatRequest): Promise<ChatResult>;
  embed(req: EmbedRequest): Promise<number[][]>;
}
interface ChatRequest {
  model: ModelRef | { position: string };
  messages: Message[];                 // owned model; wire adapter converts
  tools?: ToolSchema[]; toolChoice?;
  responseFormat?: ZodType;            // structured output (summaries, fact extraction)
  signal: AbortSignal;
  budget?: CallBudget; fallback?: ModelRef[];
  telemetry: { sessionId; turnId; purpose: 'agent'|'summarizer'|'heartbeat'|string };
}
```

Implementation: Vercel AI SDK models wrapped with **call-level middleware**, in order:

| Middleware | Behaviour (spec 05 §4.x) |
|---|---|
| `wireAdapter` | message model → provider messages; system events → tagged user blocks; cache markers where supported |
| `budget` | pre-check tokens/cost for this call; record usage after |
| `retry` | transient errors (rate limit, 5xx, network) with backoff + `Retry-After`; never after partial output |
| `fallback` | next model in chain only if no output yet; same tool set |
| `overflow` | classify context-overflow errors per provider signatures → typed `LlmError{kind:'context_overflow', limit?}` |
| `capture` | debug request/response capture via custom `fetch` (wire JSON) with header and secret redaction; token breakdown per section (spec 05 §4.9) |
| `audit/telemetry` | OTel GenAI spans, usage events |

Errors are typed: `LlmError{kind, transient, retryAfterMs?, limitTokens?, provider, status}`
— no string matching downstream (spec 04 D-17/18).

**Provider descriptors** merge the four per-provider facts spread across Python files
(spec 05 note 3):

```ts
interface ProviderDescriptor {
  type: string;                                    // 'openai' | 'anthropic' | 'gemini' | 'bedrock' | 'ollama' | 'openrouter' | 'groq' | 'xai' | 'nvidia' | …
  create(entry, secrets): LanguageModelFactory;    // AI SDK provider
  listModels?(entry): Promise<CatalogEntry[]>;     // live catalog
  discoverWindow?(entry, model): Promise<number | undefined>;
  overflowSignatures: RegExp[];
  limitIncludesOutput: boolean;
  capabilities: { tools, vision, reasoning, cacheControl, structuredOutput };
}
```

### When a provider fails

Tested with real HTTP and SSE failures (`packages/llm/test/provider-faults.test.ts`) and in whole-app
chaos runs (`packages/cli/test/chaos.test.ts`, P8-05).

| What the provider does | What OneAgento does | What the user sees |
|---|---|---|
| 429, 5xx, a dropped connection, silence for `llm.timeout_seconds` | retry (`llm.retry`; Retry-After wins), then the fallback models | a retry note; the answer comes late |
| An error, an HTML page, half a JSON document or nothing at all inside a 200 | the same: nothing was produced, so asking again is safe | the same |
| Breaks off **after** part of the answer | no retry and no fallback, because tools could run twice | the part, then an error; never a shorter answer passed off as whole |
| Ends without a finish reason | counts as broken off, whichever provider client is used | as above |
| A finished but empty answer | asked for once more, then of the fallback models; every try counts as used tokens | the answer, or "the model returned an empty answer". After tools have run in the turn, an empty last word is accepted |
| Reuses tool-call ids (`call_0` in every answer) | a repeated id gets a new one before it is stored; results and approvals are found by it | nothing |
| Empty because of the output limit or a content filter | no retry | the reason, with the setting to change |
| Keeps failing (`llm.circuit_breaker`: calls one after the other; ones that fail together count once) | paused for `cooldown_seconds`, then one call probes it. A probe that is cancelled or abandoned lets the next one through | the fallback model at once, or "calls to it are paused" |

## 3. ModelInfoService

Merges context-window resolver, model catalog and offline profiles (spec 05 note 4):
source chain = explicit config → `model_limits` table (learned from overflow errors and
discovery) → provider discovery → bundled snapshot (models.dev-style JSON shipped with each
release, D-MODELINFO) → heuristic default. Provides window, max output, modalities, pricing
(enables cost budgets).

## 4. Context management (compaction)

`ContextManager` with pluggable strategies (spec 05 note 5):

```ts
interface ContextStrategy {
  id: string;
  shouldCompact(state: ContextState, info: ModelInfo): CompactDecision;   // tokens, pct of window
  compact(state, opts): Promise<CompactResult>;                           // returns new working window
}
```

- `prepare()` runs before **every** model call: estimate tokens (chars/4, calibrated against the provider's reported usage — ADR 0004 §6; tool schemas included),
  if above trigger → compact in-loop; always repair invalid tool-call/result pairing.
- `postTurn()` runs after the turn (background, actor-serialised).
- Default strategy `summary-tail`: structured summary (JSON schema: narrative, decisions,
  open tasks, facts-candidates) + recent tail kept **by token budget**; tool-result clearing
  of old large results as a separate cheaper strategy (fixes thrash, spec 05 D8).
- Summary persisted as `system_event{summary}`; the archive (all messages) is never
  trimmed — the working window is a view (`kept_from_seq`).
- Fact extraction is handed to MemoryService and **skipped for untrusted content and for
  roles with memory mode ≠ private** (spec 13 D2 → decision D-SUMMARY-MEMORY).
- Defaults (D-COMPACT-DEFAULTS): trigger at 75 % of window (Python: fixed 6000-token cap),
  keep tail ≥ 20 % of window.

## 5. Media generation

Image/video/speech generation are model kinds in the same registry, executed by optional
tool packages via `MediaGenGateway` (same provider descriptors where the AI SDK supports
it, custom adapters otherwise). Long jobs run as `provider_job` pending calls.

## 6. Embeddings

`embed()` uses the same registry, secrets and resilience but **no fallback** (vectors from
different models are incompatible). Each vector store collection is stamped with
`{provider, model, dims}`; mismatch → diagnostic + reindex command (spec 13 §4.10).
