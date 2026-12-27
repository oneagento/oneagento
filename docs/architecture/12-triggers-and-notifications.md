# 12 — Triggers, scheduler, heartbeat, notifications

Status: **BUILT** (design; ADRs override it) · Replaces: spec 15 structure.

## 1. One trigger model

Everything that starts a turn without a human is a **Trigger** (spec 15 note 1):

```ts
interface TriggerEvent {
  source: string;                 // 'schedule' | 'heartbeat' | 'sleep' | 'webhook' | 'file_watch' | 'http_poll' | 'social:*' | 'notification_continue'
  dedupeKey?: string;
  target: { policy: 'origin_session' | 'new_session' | 'named_session' | 'ephemeral_archive' | 'incident';
            sessionId?: SessionId; agent?: string; userId?: UserId };
  trust: 'trusted' | 'untrusted';  // inbound external content defaults to untrusted
  prompt: Part[];                  // engine instruction (system_event) + data parts (payload)
  toolScope?: ToolSelector;
}
```

`TriggerSource` plugins produce events into the JobQueue (or directly for push sources);
the **TriggerDispatcher** applies trust policy, quiet hours (IANA timezone), target policy,
rate limits, then sends a `trigger_fire` command to the target session's actor.

## 2. Scheduler

- Jobs table (§10 §5). Rules: `interval:<s>`, `daily:HH:MM`, `weekly:D:HH:MM` (kept for
  import) plus cron with timezone (`croner`); overlap policy `skip | queue | parallel`.
- `schedules:` in config seeded idempotently by id; agent tools (`schedule_task` …) create
  user jobs owned by the session/user (ownership enforced, incl. `mark_task_done`).
- Missed runs: `catch_up: none | latest | all` (default `latest`).
- Non-live target sessions are **rehydrated** (`origin_session` policy) so results appear in
  the conversation that scheduled them (spec 15 Q2).

## 3. Heartbeat

A recurring job with a prompt builder and a state scratchpad (`heartbeat_state` tool), its
own AgentSpec (default restricted: read tools, `max_criticality: mid`, escalate on demand),
own model position, deadline per run (fixes "hangs forever"), notes treated as data.
Shipped default `enabled: false`. Sessions use `ephemeral_archive` policy with retention.

## 4. Inbound sources (optional)

Webhook (HMAC-verified, mounted on the public listener), file watch (chokidar), HTTP poll —
in `triggers` core. Social sources (Discord, Telegram notify, Reddit, Twitter, YouTube,
Instagram) in `@oneagento/triggers-social`, sharing chat clients per token. All inbound
content is `data` parts with provenance, `trust: untrusted`, restricted tool scope (fixes the
prompt-injection chain, spec 15 note 3). (Python's inbound package was dead code — this is a
rebuild, decision D-INBOUND.)

## 5. Notifier (outbound)

- `notify(alert{level, title, body, sessionRef?, userId?})` → routes (by level, user) →
  sinks. Sinks are channel capabilities (`deliver`): Telegram, Discord, web push, mobile push
  (paired device), email (plugin).
- Deliveries recorded per sink with status; retry via JobQueue.
- Deep link `/continue <id>` opens an `incident` session owned by the human who continued it
  (spec 15 Q7).
