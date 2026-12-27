# ADR 0016 — Discord (P6-02)

Date: 2026-12-11 · Status: **Accepted** (within the freedom granted in ADR 0001; builds on
ADR 0015)

## Context

The work-package list named discord.js. Spec 10 §4.9 (CH-130…CH-140) describes Python's
discord.py bot: a gateway connection, an owner list, a server filter, text replies split at
2000 characters, tool lines, errors, files out, and the alert sink. ADR 0015 put everything
that decides (who speaks, which conversation, commands, rendering) in the shared
`ChannelHost`, so a second platform should only translate.

## Decisions

1. **No discord.js.** `@oneagento/channel-discord` talks to Discord directly:
   - **Gateway** (`gateway.ts`) over the runtime's own `WebSocket` (Node 24): hello,
     heartbeats with jitter, identify, resume after a drop, reconnect when asked (op 7),
     invalid session (op 9), backoff up to 30 s.
     - A heartbeat that is not acknowledged before the next one means the connection is
       dead even if it looks open: it is closed and resumed.
     - Close codes that reconnecting cannot fix stop the bot with a reason in diagnostics:
       4004 (token), 4010–4013 (shard, version, intents) and 4014 (the Message Content
       intent is off in the developer portal, with the fix spelled out).
     - 4007 and 4009 identify afresh instead of resuming.
   - **REST** (`api.ts`) over `fetch`, API v10: the half-dozen routes a bot needs. A rate
     limit of up to 30 s is waited out once. The token is only in the Authorization header
     and never appears in an error.
   - Why: discord.js brings a large dependency tree (its own WebSocket and REST packages,
     caches of every guild, channel and member) for about 300 lines of protocol, and its
     caches are what Python's CH-137 note calls "library auto-reconnect only", which we
     want to control and test. The protocol is stable and versioned.
   - Tests run against a real local WebSocket gateway (`ws` server in the test stand-in)
     that drops connections, asks for reconnects, ignores heartbeats and refuses intents.
2. **Shared runner.** Starting, stopping, restarting on a token change, the
   `<type>_open_as_owner` posture rule and diagnostics moved from the Telegram feature into
   `runChannel` / `openAsOwnerRule` / `botToken` in `@oneagento/channels`. Both bots use them,
   so they cannot drift apart.
3. **Config** `channels.discord` (live, operator only): `enabled`, `bot_token` (secret
   reference; else `DISCORD_BOT_TOKEN`), `owner_ids` (Python's name: user or channel ids;
   `all` = anyone), `guild_ids` (empty = every server and direct messages; when set,
   direct messages are ignored, as in Python CH-133), `allow_dms` (P8-04, spec 10 D-17:
   default false; on, direct messages and DM slash commands are taken even when `guild_ids`
   is set; who may speak is unchanged), `session_scope`, `role`,
   `show_tool_calls`, `max_file_mb`, `api_root`. Who may speak follows ADR 0015 §3: an auth
   chain `channel_allowlist` entry for `discord` decides first; else `owner_ids` speak as the
   owner with `role`; `all` without a chain entry is the `discord_open_as_owner` posture
   error and the bot does not connect unless the risk is accepted.
4. **Receiving.** `MESSAGE_CREATE` from people only (not bots, itself or webhooks), only
   plain and reply messages, only listed servers. A mention of the bot is removed from the
   text. Attachments are passed on as inbound files (downloaded from Discord's CDN only if
   accepted). The idempotency key is the message id, so an event replayed on resume lands
   once.
5. **Sending.** Discord renders Markdown itself, so the agent's text goes as written, in
   pieces of at most 1900 characters (code fences closed and reopened), with
   `allowed_mentions: {parse: []}` so nothing the agent writes pings `@everyone`, a role or a
   person. Tool lines are quiet subtext (`-# 🔧 name…`, no notification); errors are
   escaped. Files are uploaded as attachments up to 10 MB (a bot's limit without server
   boosts); a larger one gets a message saying so.
6. **Approvals.** Three buttons (Once / This conversation / Deny, `custom_id`
   `ap:<id>:o|s|d`). A press is answered at once (Discord allows 3 s) with a deferred update;
   the host then decides as the person who pressed, and edits the prompt to show the
   decision without buttons. A refusal ("only the owner can answer this") goes back as an
   ephemeral message only the presser sees. An id too long for a button falls back to the
   `/approve` and `/deny` text commands.
7. **Commands** are the shared ones, typed as plain messages (`/new`, `/continue <id>`,
   `/link <code>`, `/heartbeat`, …): a superset of Python's Discord bot (CH-135 had only
   `/heartbeat` and `/rebuild`). They are also in Discord's `/` menu (#48):
   - At start the bot reads its global application commands and replaces them with one bulk
     `PUT` only when they differ (creating commands has a daily limit). Each is a chat-input
     command for servers and the bot's DMs (`contexts: [0, 1]`); a command with an argument
     (`ChatCommand.arg`: link code, notification id, note, approval id) has one required
     string option. A failure is a warning; the typed form keeps working.
   - A chosen command (`INTERACTION_CREATE` type 2) is answered at once with a deferred reply
     only the sender sees (type 5, ephemeral), then handed to the host as the same
     `/name arg` text with `replyRef` = the interaction token. The host runs it through the
     same router and scope checks; its reply edits the deferred one
     (`PATCH /webhooks/{app}/{token}/messages/@original`, longer ones add ephemeral
     follow-ups). When the host does not answer the sender (not allowed), or the input is
     not a command, the adapter's `dismiss` deletes the "thinking…" reply. Servers outside
     `guild_ids` get no answer, as for messages.
8. **Alerts.** The notifier's `discord` sink (TST-1100/1101, CH-139) posts to
   `channel_id` (Python's `notify_router.discord_channel_id` maps to it) with the token alone,
   bot on or off; a failed post is reported as failed with Discord's reason.

## Not done here

- Autocomplete for command arguments (approval and notification ids).
- Typing indicator renewal beyond the host's 10-minute cap, voice, threads as separate
  conversations (a thread has its own channel id, so it already is one).
- Sharding (one connection serves up to 2,500 servers; 4011 says so if ever needed).
