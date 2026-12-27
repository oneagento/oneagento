# ADR 0011 — Inbound sources (P5-04)

Date: 2026-12-03 · Status: **Accepted** (within the freedom granted in ADR 0001; D-INBOUND)

## Decisions

1. **Live, not inert** (NTF-010): Python's `notifications:` section kept its name and fields but
   never ran. Here it does: `notifications.enabled` plus `sources[]` of type `webhook`,
   `file_watch` and `http_poll` (D-INBOUND). Other types register with `INBOUND_SOURCE_TYPES`;
   the social ones (twitter, reddit, discord, telegram, youtube, instagram) are reported as
   "comes with @oneagento/triggers-social" until that package exists (it exists since P7-06,
   ADR 0025).
2. **Webhooks live on the server, signed** (fixes D-1, D-2): `POST /api/v2/hooks/{name}` on the
   operator listener and the public one (`server.public`), instead of a separate unauthenticated
   port (`host`/`port` are ignored). The body must be signed with the source's `secret`:
   `X-Agento-Signature` or GitHub's `X-Hub-Signature-256`, `sha256=<hex HMAC-SHA256 of the exact
   bytes>`. A source without a secret accepts nothing. The server's body limit applies; any JSON
   body works, a top-level array included. Each POST is delivered straight into the source's
   conversation inbox (no buffer to lose), and a repeated `X-Agento-Delivery` /
   `X-GitHub-Delivery` id is dropped by the inbox key. Unknown, disabled and non-webhook names
   all answer 404. To keep the signed bytes, routes may declare `rawBody` (new `RouteDef`
   option); the bytes are read once within the body limit and the usual parsing continues.
3. **Polling** keeps Python's behaviour: start seeds a snapshot; the first poll is one interval
   later; each poll reports one event with `added` / `removed` / `changed`. `file_watch` paths
   start at the instance folder (Python: the process's working folder) and hidden files are
   skipped; `http_poll` headers may use `${secret:NAME}` (and Python's `secret:NAME`), the fetch
   is non-blocking with a 10 s timeout and a 1 MiB cap (D-3), and a network failure backs off
   30 s, logging offline and back once. `poll_interval` is at least 5 s (Python allowed 0).
   Snapshots were in memory at first; since P7-06 they are saved (ADR 0025 §3), so the first
   poll after a restart reports what changed while the agent was stopped.
4. **Events are untrusted data in their own conversation.** Each source has one conversation
   (kind `trigger`, "Inbound: <name>") for its user (`user_id`, default
   `identity.default_user_id`); the event arrives as an engine event with the source's
   `instructions` and the change as a `data` part (cut at 20,000 characters), and the turn is
   untrusted. Its tools are therefore what the agent allows on outside content
   (`trust.untrusted_tools`; by default read-only, low impact — so no alerts, memory writes or
   commands). A source may name an `agent` with a wider untrusted tool set when the operator
   wants more (for example `notify_user`). Python's text went in as a human message (NTF-009).
5. **What starts a turn**: additions by default (`trigger_on: [added]`, as Python); `removed`
   and `changed` can be added. `max_events_per_hour` (default 60) drops a flood and logs it.
6. **v1 `/config/notifications`** (the phone app's settings screen) shows the section with
   secrets masked; a save that sends the mask back keeps the stored secret.
