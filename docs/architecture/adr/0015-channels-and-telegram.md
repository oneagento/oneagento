# ADR 0015 — Chat channels and Telegram (P6-01)

Date: 2026-12-11 · Status: **Accepted** (within the freedom granted in ADR 0001; D2,
D-CHANNEL-SESSION)

## Decisions

1. **Two packages.**
   - `@oneagento/channels` holds what every chat channel shares:
     - the adapter contract and manifest;
     - the `ChannelHost`, which handles senders, conversations, commands and outbound events;
     - the renderer;
     - the command router.
   - `@oneagento/channel-telegram` is the Telegram adapter. Discord (P6-02) will be a third package
     on the same core.
   - An adapter only translates the platform. Everything that decides something lives in the
     host, so Telegram and Discord can't drift apart (spec 10 note 1).
2. **No Telegram SDK.** Architecture 08 named grammY. A small client over `fetch` was chosen
   instead, which is what spec 10 CH-110 also describes (plain HTTP):
   - The adapter needs about a dozen Bot API methods.
   - grammY ships a `node-fetch` v2 polyfill that Node 24 doesn't need.
   - Long polls are cancelled with `AbortController`, so shutdown never waits 30 s (CH-116).
   - Tests inject `fetch`, as the webhook sink does.
   - Rate limits are honoured: a 429's `retry_after` is waited out, once.
3. **Who is speaking.** The speaker is the sender (`per_user`) or the chat (`per_chat`, §4); in
   a private chat the two are the same. For each incoming message the host works out a
   principal, in this order:
   1. **The auth chain.** If an `auth.authenticators` entry of type `channel_allowlist` covers
      this channel, the chain decides, asked about the speaker (CH-043). With `per_user`, each
      listed person is their own user: their linked account, or `telegram-<id>`. Without it a
      listed person is the owner, linked or not, and `/link` says so.
   2. **Otherwise, the channel's own list** (Python's setup). A chat or sender in
      `allowed_chat_ids` speaks as the instance owner (`identity.default_user_id`), with the
      role in `channels.telegram.role` (default `operator`). Listing a group lets all its
      members in.
   3. **Anyone else is ignored**, logged at debug level. Telegram has no way to send them an
      answer that leaks nothing, so by default they get none. P8-04 (ISS-133):
      `channels.telegram.unknown_chat_reply: hint` (default `silent`) tells such a chat its
      chat id (and the sender's id in a group), at most once an hour per chat, and logs the
      ids at info, so the owner can find the id to list. The agent never sees the message.

   `"all"` without a `channel_allowlist` entry would make everyone on Telegram the owner.
   Python allowed that. Here it raises the error-level posture finding `telegram_open_as_owner`
   (TST-0832), and the bot does not start until the list is fixed, a `channel_allowlist` entry
   covers Telegram, or the risk is accepted in `security.accept_risks`.
4. **Which conversation** (D-CHANNEL-SESSION). `channels.telegram.session_scope` decides:
   - **`per_user`** (default): one conversation per person per chat. In a private chat, that
     is simply the chat.
   - **`per_chat`**: one conversation for the whole chat. Here the chat is the speaker
     (Python CH-127), so everyone in a group drives one conversation owned by one user.

   The choice is stored as a session binding:
   - surface `telegram`;
   - owner: the principal's user;
   - key: `<chat>` or `<chat>:<sender>`.

   `/new` starts a fresh conversation and moves the binding to it. The binding is in the
   database, so after a restart the same chat continues the same conversation (D2).
5. **Outbound.**
   - The host follows every event on the bus and sends those of bound conversations to their
     chat. Bindings are loaded at start.
   - So a scheduled task, a sub-agent's report or an approval that ends in a bound
     conversation reaches Telegram even if nobody has written since the restart.
   - The renderer turns events into intents, following the manifest:
     - a final text (Telegram's manifest is `final_only`);
     - a progress line for tool calls (`show_tool_calls`, default on);
     - the typing indicator, re-sent every 4.5 s while a turn runs;
     - the error text;
     - approval prompts;
     - files.
   - Text is converted from Markdown to Telegram's HTML subset. If Telegram rejects the markup,
     it is sent again as plain text. Long text is split at paragraph and line breaks into
     4096-character pieces. Python cut it off at 4096 (CH-124), and a Markdown error lost the
     message.
6. **Inbound once.**
   - Each update reaches the conversation with the key `telegram:<bot id>:<update id>`.
   - An update redelivered after a crash, between handling it and the next poll's
     acknowledgement, is absorbed by the inbox. This is the delivery rule from ADR 0008.
   - Edited messages are ignored. Python ran an edit as a new message, which repeated the
     turn.
7. **Commands** (`CommandRouter`, shared). Each command declares the scope it needs, and
   commands are read before any conversation is created:

   | Command | What it does |
   |---|---|
   | `/start`, `/help` | List the commands |
   | `/new` | Start a fresh conversation |
   | `/cancel` | Stop the running turn |
   | `/link <code>` | Link this Telegram account to a user, with a code from `POST /api/v2/auth/link-codes` |
   | `/continue <alert id>` | Open the alert's incident conversation and bind this chat to it (ADR 0010 §6) |
   | `/heartbeat <note>` | Leave a note for the next check-in |
   | `/rebuild`, `/refresh` | Say the next message uses the current settings (Node applies config live; nothing is rebuilt) |

   Anything else starting with `/` is passed to the agent as text.
8. **Approvals** are messages with three buttons: once, for this conversation, deny.
   - The button press is authorised as the person who pressed it.
   - The answer goes through `ApprovalService.resolve`.
   - The message is edited to show the decision.
   - `/approve <id>` and `/deny <id>` do the same without buttons.
9. **Files.**
   - **Incoming:** photos, documents, voice, audio and video up to `max_file_mb` (default 20,
     the Bot API's limit) are stored in the media store as the sender's inbound files and
     attached to the message, with the caption as its text. The model sees one line per file
     (`[attachment: … id=med_…]`). It opens them with `read_attachment` (text files, as
     untrusted data; its own `attachments` group, so read-only agents get it) or copies them
     into the workspace with `save_attachment` (a file-writing tool, same approval rule as
     `write_file`). Nothing is written to disk on arrival, so an open bot cannot be used to
     fill the disk (#46). A saved copy stays outside content: `read_file` returns a file whose
     exact bytes arrived as an attachment (sha256 match in the media store) as untrusted data,
     so a script someone sends is described, not carried out (#47; the shell does not mark it).
     Showing images to a model that can see them is #28.
   - **Outgoing:** a media part in a tool result or in the assistant's message is uploaded as
     a photo (images) or a document (anything else).
10. **Alerts.** The notifier gets a `telegram` sink type (settings: `chat_id`). It sends the
    alert text and a line telling the reader to send `/continue <id>`. It works with the bot
    token alone, even while the channel is off (TST-1098..1101).
11. **Lifecycle.**
    - The channel runs when `channels.telegram.enabled` is true and a token is set.
    - The token comes from `bot_token`, which may be a `${secret}` or `${env}` reference, else
      from the `TELEGRAM_BOT_TOKEN` environment variable.
    - At start it calls `getMe` and registers its commands. Only the first 8 characters of the
      token are logged (CH-113).
    - Settings apply live. The allowlist, roles and scopes are read for every message. A
      change of token or `api_root`, or turning the bot on or off, restarts only the channel.
      Python needed a process restart for any of these (CH-153).
    - A failure marks only the channel as failed, with a fix hint (CH-151).
    - Transport is long polling by default. Python slept `poll_interval_seconds` after every
      batch; here that setting is only the wait after a failed poll, doubled up to 30 s, so
      answers come at once.
    - `mode: webhook` (P6-03), for servers and containers: at start the bot calls `setWebhook`
      with `<webhook_url or media.public_base_url>/api/v2/channels/telegram/webhook` and a
      `secret_token` made from the bot token (sha256, so there is nothing else to set up; whoever
      has the token controls the bot anyway). The route is on the public listener, checks the
      `X-Telegram-Bot-Api-Secret-Token` header in constant time (401 otherwise), hands the update
      to the adapter and answers 200 once it is handled; a repost is dropped by the update-id
      idempotency key. A non-https or missing address keeps the bot off with a fix hint. Stopping,
      or switching to polling, calls `deleteWebhook` without dropping pending updates.
    - Through a tunnel the request's Host is the tunnel's name, which the DNS-rebinding guard
      refused (found in the live test). Plugins now declare the public addresses they hand out
      (`PUBLIC_ADDRESSES`: the webhook URL, `media.public_base_url`). The public listener alone
      accepts those host names; any other name still needs `server.allowed_hosts`.
    - `agento run --no-telegram` keeps the bot off for that run; a missing token is a warning,
      not a failure (CLI-150/151).
    - A bot that cannot start, or fails later, marks only itself; the agent keeps answering on
      every other surface (ENG-102). Shutdown stops the bots before the engine closes
      conversations, because channel plugins require the engine and the kernel stops plugins
      in reverse order (CH-154). Stopping a bot (also for a restart) may take at most 10 s;
      then shutdown goes on without it (ENG-103). Config changes after shutdown are ignored.
    - P8-04 (spec 10 D-20): a bot that fails to start tries again by itself after 5 s, then
      twice as long each time up to 5 min, until it runs, its settings change (an immediate
      attempt) or the instance stops. A token refused while running still waits for a config
      change: it will not fix itself.
    - P8-04 (spec 10 D-19): the host's in-memory bindings (conversation → chat) are a cache
      of the stored ones, in least-recently-used order, capped at 5000; a closed conversation
      is dropped, and a chat that was let go is tracked again by its next message.

## Not done here

- Discord (P6-02).
- Streaming by editing messages: Telegram allows about one edit per second per chat, so a final
  message is clearer.
