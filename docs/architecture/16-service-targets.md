# 16 — Service targets and alerts

What to expect of a running instance, and which metric tells (spec 17 ISS-112, ADR 0032). The targets are
for one process on a small server. They leave the model out: OneAgento cannot make a provider faster.

## 1. Targets

| Target | Over 30 days | Measured by |
|---|---|---|
| **It is up** | ready 99.5 % of the time (3 h 36 min off) | a probe of `/health/ready`, or `up` in Prometheus |
| **Turns end well** | under 1 % fail for a reason inside OneAgento | `agento_turns_total` with `status="error"` and `reason="unknown"` |
| **It adds little** | 95 % of turns take under 0.25 s of OneAgento's own time | `agento_turn_overhead_seconds` |
| **Messages start at once** | 95 % start within 1 s | `agento_message_wait_seconds` |
| **It is not overloaded** | event loop held up under 0.25 s (p99) | `nodejs_eventloop_lag_p99_seconds` |
| **Approvals show up** | a request can be answered within 1 s | `tools/load/run.mjs mixed` (0.05 s p50, 0.1 s p95) |

*Error budget:* what a target leaves over may be used up. When one is missed for a month, work that makes
OneAgento steadier goes before new features.

Failures of the model provider (`rate_limit`, `server_error`, `network`, `auth`) are not OneAgento's, but people
feel them: alert on them separately.

## 2. Where it stands

Apple M1, SQLite, fake model, 2026-12-25:

| Conversations at once | Own time per turn, p95 | Event-loop lag, p99 |
|---|---|---|
| 1 | under 50 ms | 36 ms |
| 10 | under 25 ms | 54 ms |
| 50 | under 10 ms | 103 ms |
| 100 | under 10 ms | 159 ms |

**Read the two together.** Past about 100 conversations at once the process is busy, and answers from the
model lie unread for a while. That time counts as waiting for the model, so the own time stays low while
people wait longer: the load test sees 0.3 s added at 100. The lag is the number that shows it.

## 3. Metrics

| Metric | Labels |
|---|---|
| `agento_turns_total`, `agento_turn_duration_seconds` | `trigger` (human, schedule, heartbeat, inbound, …), `status`, `reason` |
| `agento_turn_overhead_seconds`, `agento_message_wait_seconds` | |
| `agento_model_calls_total`, `agento_model_call_duration_seconds`, `agento_model_first_output_seconds` | `model`, `outcome` |
| `agento_model_tokens_total` | `model`, `direction` |
| `agento_tool_calls_total`, `agento_tool_duration_seconds` | `tool`, `outcome` |
| `agento_messages_refused_total` | `reason` (rate_limited, budget_exceeded, busy, …) |
| `agento_http_requests_total`, `agento_http_request_duration_seconds` | `method`, `route`, `status` |
| `agento_component_problem` | `component`: 0 fine, 1 degraded, 2 failed |
| `agento_provider_paused` | `provider`: 1 while the circuit breaker holds calls back |
| `agento_approvals_waiting`, `agento_inbox_waiting`, `agento_live_conversations`, `agento_live_connections`, `agento_info` | |
| `process_*`, `nodejs_*` | memory, CPU, event-loop lag |

## 4. Prometheus

```yaml
scrape_configs:
  - job_name: agento
    authorization: {credentials_file: /etc/prometheus/agento-token}   # an API key of a role with diagnostics:read
    static_configs: [{targets: ['127.0.0.1:14014']}]
```

```yaml
groups:
  - name: agento
    rules:
      - alert: AgentoDown
        expr: up{job="agento"} == 0
        for: 5m
      - alert: AgentoPartFailed
        expr: agento_component_problem == 2
        for: 10m
      - alert: AgentoTurnsFail
        expr: sum(rate(agento_turns_total{status="error",reason="unknown"}[1h])) / sum(rate(agento_turns_total[1h])) > 0.01
        for: 15m
      - alert: AgentoProviderFails
        expr: agento_provider_paused == 1
        for: 5m
      - alert: AgentoOverloaded
        expr: nodejs_eventloop_lag_p99_seconds > 0.25
        for: 15m
      - alert: AgentoApprovalsWait
        expr: agento_approvals_waiting > 0
        for: 1h
```

## 5. Traces

`agento plugin add @oneagento/otel`, then `otel: {endpoint: "http://localhost:4318"}` for any collector that takes
OTLP over HTTP (Jaeger, Tempo, Grafana Alloy, the OpenTelemetry Collector). Each turn is one trace:
`invoke_agent`, with `chat` and `execute_tool` under it. No texts are sent.
