# ADR 0038 — Notification channels

Date: 2026-12-27 · Status: **Accepted** · Extends ADR 0010

## Why

A reminder was answered in its conversation and nowhere else. With the chat closed, or another
conversation open, nobody saw it. Alerts already had storage, routing and retries, but only the
agent's `notify_user` used them, and nothing worked without setting up a service first.

## Decisions

1. **One pipeline.** The answer of a scheduled run becomes an ordinary alert (`source: schedule`)
   when nobody sees the conversation at that moment. The engine decides, not the model. Failures and
   approval requests of scheduled runs are alerts too. Runs of outside text raise none.
2. **Who is looking** is asked of the surfaces: `EventBus.addAudience` (WebSocket and SSE presence,
   chat bots for the chats they serve, the terminal chat). It covers one process: with replicas, a
   person watching through another replica may get an alert as well.
3. **`desktop` is a sink** for macOS (`osascript`), Linux and BSD (`notify-send`) and Windows (a
   toast through PowerShell). No dependencies. Alert text is an argument or an environment variable,
   never part of a script. The `personal` profile routes every level to it; other profiles are as
   before. No desktop is a permanent result, which is recorded and not retried.
4. **Open apps get a live event**, `notification.created`: over the WebSocket after an `alerts`
   frame (opt-in, so that existing clients see nothing new) and as SSE on
   `/api/v2/notifications/stream`. It is only for the alert's own user, also when the credential may
   read everyone's conversations. It crosses replicas with the event bus and is not stored; the
   alert is.
5. **The extension point stays `NOTIFY_SINK_TYPES`** (`notify-sink`): a plugin of one file without
   dependencies can add a channel. The guide's example is run by a test.
6. **Continuing** the answer of a scheduled task opens the conversation it was given in, not an
   incident conversation.

## Not built

Web Push for closed pages (needs keys, stored subscriptions and a service worker in the web app),
push to the phone app, and a sink for message queues. Each is a sink type for later.
