# ADR 0025 — Social inbound sources, saved poll snapshots and chat watchers (P7-06)

Date: 2026-12-17 · Status: **Accepted** (follows ADR 0011 and 0020; implements spec 15 §4.3
NTF-030–035 and §4.4 NTF-040–045; fixes spec 15 D-4, D-5, D-24; closes the "persisted poll
snapshots" item of #28)

## Context

Python's `core/triggers/social/` has a `SocialMediaSource` base and six sources: Twitter,
Reddit, Discord, Telegram, YouTube and Instagram. Each one polls on its own timer, sends one
event per poll, and keeps a set of seen ids. Spec 15 lists these defects:
- **D-4:** the seen set is cut by turning it into a list and dropping half, so the order is lost
  and it forgets ids at random.
- **D-5:** the Instagram token is put in the query string.
- **D-24:** the Telegram and Discord sources open a second client on the bot's token. Two
  `getUpdates` callers on one Telegram token take each other's updates, and Discord allows one
  gateway session per bot.

Other problems found while porting:
- Twitter asks for `/2/users/me` with an app bearer token. X refuses that, so the source never
  reports anything.
- YouTube uses the Data API search: an API key and 100 quota units a call, which is about 100
  polls a day.
- Every poll snapshot lives in memory, in core (ADR 0011 §3) as in Python. Anything that happens
  while the agent is stopped is lost: the next start takes a fresh snapshot.

## Decisions

1. **New optional plugin `@oneagento/triggers-social`.** It registers these source types with
   `INBOUND_SOURCE_TYPES`:
   - `reddit`;
   - `youtube`;
   - `twitter` (alias `x`);
   - `instagram` (alias `facebook`);
   - `telegram` and `discord`.

   Sources are configured as `notifications.sources` entries, as in Python. Settings unknown to
   core go to the source, so the plugin owns no config section. Events reach the agent the way
   ADR 0011 §4 describes: untrusted data, in the source's own conversation.
2. **One base for all of them** (`socialSource`, NTF-030–035):
   - **Rate limits:** a `RateLimited` error opens a window in which nothing is fetched. The
     window uses `Retry-After`, X's `x-rate-limit-reset`, or the source's default: Reddit 60 s,
     X 900 s, Meta and YouTube 1 h.
   - **Offline:** a connection failure waits 30 s, logged once, and "back online" is logged once.
   - **Start:** it signs in and takes a snapshot, so only later items are reported. If the
     platform is offline or rate limited at start, the snapshot is taken at the first poll that
     reaches it. Any other failure, such as a wrong token or an unknown user, fails the start
     with the platform's own words. The inbound plugin's diagnostics show that failure.
   - **Keywords:** `keywords` (any match, case-insensitive) filter what is reported. Items
     filtered out are not marked seen.
   - **Events:** what is left is one event per poll, `<name>_event`.
   - **Seen ids:** at most 5,000 ids, kept in arrival order, and the oldest are forgotten
     (fixes D-4). An item repeated within one fetch is reported once.
3. **Poll snapshots are saved (#28).**
   - Migration `0026_inbound_state` adds the table `inbound_state` (source, fingerprint, state).
     `InboundStateStore` is a store class in `@oneagento/store`.
   - `SourceContext.state` gives each source `load()` and `save()`.
   - The fingerprint is the source's type and settings. If they change, the snapshot is dropped
     and the source starts fresh. Snapshots of sources that are no longer configured are
     deleted.
   - What each source saves: `file_watch` saves its file map, `http_poll` its last value, and
     social sources their seen ids.
   - Effect: after a restart, the first poll reports what changed while the agent was stopped.
     This replaces the last sentence of ADR 0011 §3.
4. **Telegram and Discord read chats through the agent's own bot** (fixes D-24).
   - `@oneagento/channels` gains a `CHANNEL_WATCHERS` registry. If a watcher for the bot's platform
     watches a chat, the `ChannelHost` gives that chat's messages to the watcher, from any
     sender, and does not answer them. A watched chat is a feed, not a conversation.
   - The plugin registers one watcher per platform. The watcher passes messages to the running
     sources that list the chat (`chat_ids` or `channel_ids`). Each source buffers at most 500
     messages; when more arrive, the oldest are dropped and a warning is logged. Each poll takes
     everything buffered.
   - The bot must be on (`channels.telegram` or `channels.discord`). Doctor says so if it is not.
   - A Telegram bot in a group sees ordinary messages only with privacy mode off (BotFather
     `/setprivacy`) or as an admin.
   - Watching the owner's own DM with the bot would stop the bot from chatting there, so DMs
     are not watched.
5. **Platform choices:**
   - **Reddit:** OAuth as a "script" app. With `username` and `password` it uses the password
     grant and also reads the unread inbox, without marking it read. Without them it uses
     `client_credentials` and reads posts only; Python needed all four values. It reads
     `/r/{sub}/new` on `oauth.reddit.com` with a `User-Agent` naming the user, as Reddit asks.
   - **YouTube:** the channel's public Atom feed
     (`https://www.youtube.com/feeds/videos.xml?channel_id=…`). It needs no key and costs no
     quota. `channel_ids` must be `UC…` ids; channel names and handles are rejected with that
     message.
   - **X:** an app bearer token. Use `username` (its mentions; the id is looked up once at start)
     or `query` (recent search). This fixes Python's `/users/me` call.
   - **Meta:** the Graph API (`graph_version`, default `v21.0`) with the token in the
     `Authorization` header, never in the address (fixes D-5). It reads `ig_user_id` media and
     `page_id` posts. Graph rate-limit codes 4, 17, 32 and 613 open a window instead of being
     swallowed.
6. **Credentials** are source settings that may use `${secret:NAME}`. Their defaults are
   Python's environment variable names:
   - `REDDIT_CLIENT_ID`, `REDDIT_CLIENT_SECRET`, `REDDIT_USERNAME`, `REDDIT_PASSWORD`;
   - `TWITTER_BEARER_TOKEN`;
   - `META_ACCESS_TOKEN`.

   The plugin's `onCheck` names missing secrets and a bot that is off. A source that cannot
   start names its first problem.

## Consequences

- No new npm dependencies: plain `fetch`, and a small Atom reader for the YouTube feed.
- Old Python configs keep working when the env names match. Two things change:
  - YouTube's `api_key` is no longer needed;
  - Twitter needs a `username` or a `query`, because the old config never worked.
- Live: the real YouTube feed was read on 2026-12-17. A full run against a local stand-in feed
  (`tools/dev/fake-youtube-feed.mjs`) produced an agent turn, and a video posted while the agent
  was stopped was reported after the restart. Reddit, X, Meta and the chat watchers are covered
  by automated tests only: they need the owner's accounts, or a message sent in a watched chat.
