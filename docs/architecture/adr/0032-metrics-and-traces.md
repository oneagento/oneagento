# ADR 0032 — Metrics in the core, traces through a plugin (P8-05)

Date: 2026-12-25 · Status: **Accepted** (recommended option, owner's standing go-ahead) · Spec 17 ISS-112, ISS-047

## Context

`/health` said whether OneAgento works, but nothing said how well: how long turns take, what fails, what
waits. P8-04 had added a `Tracer` seam with spans for turns, model calls and tool calls, and no exporter.

## Decision

- **Metrics are in the kernel**, in memory, with no dependency (`kernel/src/metrics.ts`). They are read at
  `GET /metrics` in the Prometheus text format.
- **They come from the spans.** `meteredTracer` wraps whatever `TRACER` is there and measures each span as
  it ends, so the engine has one set of measuring points for metrics and traces.
- **Labels are names from the config or the code**: a route template, a model, a tool, a kind of error. Never
  a user, a conversation, a path or a text. Each metric keeps at most 500 label sets; the rest is added up
  under `other`.
- **`/metrics` needs `diagnostics:read`**, always. Prometheus can send a bearer token, and on the personal
  profile a request from the same machine already is the operator. There is no switch to open it.
- **Trace export is a plugin**, `@oneagento/otel`: OTLP over HTTP in its JSON form, written by hand (about 150
  lines) instead of the OpenTelemetry SDK with its dozens of packages. It sends in the background, keeps at
  most 4,096 spans while the collector is down, and never holds up a turn. Names, times, token counts
  and ids go out. Prompts, answers and tool arguments do not.

## Consequences

- With several replicas, each has its own `/metrics`; the monitoring system adds them up.
- `agento_turn_overhead_seconds` leaves out the time spent waiting for models and tools. When the process
  is overloaded, answers lie unread for a while and that counts as waiting, so it stays low. The event-loop
  lag shows overload.
- Trace ids go out to MCP servers and other agents. A turn that another agent starts begins a new trace
  here; joining the caller's is left for when somebody needs it.
