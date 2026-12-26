# ADR 0010 — Notifier (P5-03)

Date: 2026-12-03 · Status: **Accepted** (within the freedom granted in ADR 0001)

## Decisions

1. **Stored first, always** (NTF-050): an alert is a row in `notifications` (migration 0018)
   before anything is pushed, so the apps show it whatever happens to delivery. Pushing is off
   unless `notify_router.enabled`.
2. **Deliveries per sink** (architecture 12 §5): `notification_deliveries` records each sink's
   status, attempts and error, instead of Python's single `delivered`/`delivery_error`; the v1
   answer still gives those two, computed from the rows. A failed sink is retried through the job
   queue (first retry after 30 s, then backing off up to an hour, `max_attempts` per sink).
   Sinks never throw; a sink that is not configured, or whose type is not installed, is a failed
   delivery with that reason (NTF-053, NTF-055).
3. **Sinks are a registry** (`NOTIFY_SINK_TYPES`). Built in: `webhook` (operator-configured URL,
   so it may be on the local network; `json` or `text` body — text suits ntfy and similar; header
   values may use `${secret:NAME}`). Telegram, Discord, web push and paired-device push register
   their types when those channels arrive (Phase 6). Python's config keeps working: the names
   `telegram`, `discord`, `web_push`, `paired_device` exist by default (Telegram and Discord using
   `telegram_chat_id` / `discord_channel_id`), and a config with only `heartbeat.notify_channel:
   tg-<chat>` routes every level to Telegram (NTF-063). Configured `sinks` add names or replace
   these.
4. **`notify_user`** is available in every conversation, not only heartbeat ones: an agent doing
   scheduled or long work for the user may need to reach them. It is a writing tool, so a turn on
   outside content (untrusted) cannot raise alerts, and in the heartbeat's restricted tool set it
   is one of its own tools. The alert is for the user the turn runs for; `source` is `heartbeat`,
   `incident` or `agent` (fixes D-11).
5. **Continue** opens an incident conversation (kind `incident`) owned by the person who
   continued the alert (spec 15 Q7), with their pinned agent or the default; the handover reaches
   the agent as an engine event. The claim is compare-and-set, so two clicks (or two people) get
   the same conversation (Python could create two). The call waits up to two minutes for the
   agent's first answer (`reply`), as Python's did; v2 `?wait=false` answers at once. Others'
   alerts are "not found" unless the caller has `sessions:all`; continuing needs `chat:send`.
6. **Not built:** routing by user (one router per instance, as Python); email and other sink
   types (plugins); the Telegram `/continue <id>` command (Phase 6, with the channel).

## Addendum — Phase 5 sweep (2026-12-10)

7. **Deliveries are queued with the alert** (`NotificationsRepo.createQueued`). The alert and one
   delivery job per routed sink are written in one transaction, due 30 s later. The push is
   still tried at once. If it works, the job is cancelled; if it fails, the job is the retry; if
   the process dies first, the job does the push. A job whose delivery is already recorded as
   sent is completed without pushing again. Before, a crash right after storing an alert meant
   it was never pushed. A push can still repeat if the process dies between pushing and
   recording it (at-least-once, D-DELIVERY).
