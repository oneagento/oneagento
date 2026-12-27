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

## Addendum (2026-12-28): closed pages, signatures, Redis

1. **`web_push`** sends to every browser the alert's user subscribed. The messages are encrypted
   (RFC 8291) and signed (VAPID, RFC 8292) with Node's own crypto; no dependency. Checked against the
   example of the RFC, and once through a real push service.
2. **One signing key per instance**, made at first use and kept encrypted with the other
   credentials, so that replicas share it. A subscription remembers the key it was made for: with
   another key it is dropped, not tried for ever.
3. **The address comes from the user, so it is not trusted.** Only the push services of the known
   browsers are called, over https, without following redirects. `notify_router.web_push.services`
   adds more. The API never gives an address back.
4. **One browser that got the alert is enough.** Failures are tried again only when none did.
   404 and 410 remove the browser.
5. **What leaves:** the text and ids, never the note the agent wrote for itself.
6. **Webhooks can be signed** the way inbound webhooks check it, so two instances can be connected.
7. **`redis`**, in the plugin `bus-redis`: a stream (kept) or a channel (nobody listening counts as
   not delivered).

## Not built

Push to the phone app through the platform's service, and MQTT.
