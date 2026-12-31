# Recipes

Each block is a complete part of `agento.yaml` for version 1.0.0-rc.5 or newer. Merge it into the sections that are
already there: every top-level name may appear only once.

- [Models](#models)
- [Character](#character)
- [Telegram](#telegram)
- [Discord](#discord)
- [Timezone and schedules](#timezone-and-schedules)
- [Check-ins](#check-ins)
- [Alerts](#alerts)
- [Web app](#web-app)
- [What it may do](#what-it-may-do)
- [MCP servers](#mcp-servers)
- [Documents](#documents)
- [Skills and plugins](#skills-and-plugins)
- [Helper agents](#helper-agents)
- [Events from other systems](#events-from-other-systems)
- [Server and website](#server-and-website)
- [People sign in](#people-sign-in)
- [Their system sees the messages](#their-system-sees-the-messages)
- [When something does not work](#when-something-does-not-work)

## Models

`providers` say where models come from, `models` name the ones to use, `positions` give them jobs. `agent` is the one that
talks. The model must support tools. Free models disappear and get overloaded, so give them backups.

```yaml
providers:
  - { id: openrouter, type: openrouter, api_key: "${secret:OPENROUTER_API_KEY}" }
models:
  - { id: main, provider: openrouter, model: "nvidia/nemotron-3.5-lightning:free", fallback: [second] }
  - { id: second, provider: openrouter, model: "particle-ai/particle-1:free" }
positions:
  agent: main
```

Provider types: `anthropic`, `gemini`, `bedrock`, `ollama`, `ollama-cloud`, `openai`, `openrouter`, `groq`, `xai`, `nvidia`,
and `openai-compatible` (needs `base_url`). The model names above were available in December 2026: check that a name still
exists at the provider before you use it.

On the user's own computer with Ollama, no key needed. The `embed` model lets it search memory and documents by meaning
instead of by words:

```yaml
providers:
  - { id: local, type: ollama }
models:
  - { id: main, provider: local, model: "qwen3:8b" }
  - { id: embed, provider: local, model: nomic-embed-text, kind: embedding }
positions:
  agent: main
  embedding: embed
```

With OpenRouter, the cheapest one that worked well (December 2026, $0.004 per million tokens, several languages) is
`{ id: embed, provider: openrouter, model: "perplexity/pplx-embed-v1-0.6b", kind: embedding }`. It needs credit there.

Adding the first embedding model needs nothing more: what was saved before is added by itself. After changing to another one,
stop the agent and run `agento memory reindex`.

## Character

```yaml
agents:
  catalog:
    - { id: assistant, instruction_file: agents/assistant.md }
```

Write the instructions to the agent as "You …", short and concrete. The path starts at the instance folder.

## Telegram

The bot answers as the user, with their tools and memory. So it listens only to listed chats.

```yaml
channels:
  telegram:
    enabled: true
    allowed_chat_ids: []
    unknown_chat_reply: hint
```

1. The user makes a bot with @BotFather and stores its token as `TELEGRAM_BOT_TOKEN`.
2. They start the agent with `agento run` and write "hi" to the bot. It answers with the chat's id.
3. Put that number into `allowed_chat_ids: [123456789]`, and restart.

The bot works only while `agento run` is running. Only one program can read a bot's messages: if nothing arrives, look for
another one that uses the same token.

## Discord

```yaml
channels:
  discord:
    enabled: true
    owner_ids: ["123456789012345678"]
```

The token goes into the secret `DISCORD_BOT_TOKEN`. In the developer portal, **Message Content Intent** must be on. Keep the
quotes around ids: they are too long for a number.

## Timezone and schedules

```yaml
identity:
  timezone: Asia/Colombo
schedules:
  - id: morning-briefing
    description: Write a short briefing for today. List the scheduled tasks due today.
    rule: "cron:0 8 * * 1-5"
  - { id: weekly-report, description: Summarise this week's alerts., rule: "weekly:4:16:00" }
```

Rules: `interval:3600` (seconds), `daily:09:00`, `weekly:0:09:00` (0 = Monday, 6 = Sunday), `cron:0 8 * * 1-5`. In cron,
Sunday is 0 and Monday 1, so the two forms count days differently.

`identity.timezone` covers schedules, quiet hours and the time the agent tells. Leave it out to use the computer's timezone; a
server often runs on UTC, so set it there.

Write the description so that the agent can act on it alone. Its answer reaches the user as an alert when nobody has that
conversation open (see [Alerts](#alerts)), so the description does not have to ask for that. Schedules and reminders run only
while the agent runs; a run that was missed happens once at the next start.

## Check-ins

The agent wakes up by itself and looks around. Every check-in costs model tokens. It has tools that only read,
`http_check` for websites, its own notes and alerts. A complete example is [uptime-watcher](agents/uptime-watcher.yaml).

```yaml
heartbeat:
  enabled: true
  interval_seconds: 1800
  prompt: Check that https://www.example.com answers with status 200. Alert me only if something changed since your last note.
  quiet_hours: ["23:00-07:00"]
egress:
  auto_approve: ["www.example.com"]
```

For a site that is not in `egress.auto_approve`, the check-in waits for the user's yes, up to `heartbeat.timeout_seconds`
(10 minutes). `tool_scope: full` gives check-ins all tools of the agent, which they rarely need.

## Alerts

Where the agent reaches the user when no chat is open: its own alerts, answers of schedules and reminders, and tasks that
failed or wait for a yes. With the `personal` profile they are notifications on the agent's computer (`desktop`) without any
setting. This adds Telegram and the phone. With an ntfy topic, anyone who knows the name can read along, so choose one that
cannot be guessed.

```yaml
notify_router:
  enabled: true
  telegram_chat_id: "123456789"
  sinks:
    - { name: phone, type: webhook, url: "https://ntfy.sh/change-this-topic", format: text }
  routes:
    info: [desktop]
    warning: [desktop, telegram]
    critical: [desktop, telegram, phone]
```

The answers of schedules are `info`; one that failed or waits for a yes is `warning`. A route list in the file replaces
the profile's, so keep `desktop` in it if it should stay. On a server there is no desktop: leave it out.
`scheduler.alert_results: never` keeps answers of schedules in their conversation only. `agento chat` shows what the user
missed.

More channels, each named in `routes` like the others:

- **Browsers, also with the page closed:** `web_push`. The user presses **Turn on notifications** in the [web app](#web-app)
  under **Settings → Notifications**. That also adds the route. It needs `https`, or the agent's own computer.
- **A program that checks who sent it:** add `secret: "${secret:HOOK_SECRET}"` to a `webhook` sink, and its posts are signed.
- **Redis:** a sink of type `redis`, with the plugin `@oneagento/bus-redis`.

## Web app

Chat, approvals, schedules, logs and settings in a browser. It is a plugin, so ask before the download:

```bash
agento plugin add @oneagento/web
```

After a restart it is at the agent's address, <http://127.0.0.1:14014> by default. With the `personal` profile it needs no
sign-in on the agent's own computer. Any other browser or phone needs a one-time code, which the user makes in their own
terminal, because it opens the agent:

```bash
agento pair            # may chat, and sees its own conversations
agento pair --admin    # full control
```

The first one turns `pairing.enabled` on. `agento devices list` shows who is signed in, `agento devices revoke <id>` ends it.
Another device must also be able to reach the agent: see [Server and website](#server-and-website).

## What it may do

Fewer tools for one agent, and limits for one answer:

```yaml
agents:
  catalog:
    - id: assistant
      tools:
        groups: [file_ops, memory, utility, scheduler]
        exclude: [delete_file]
      budget: { max_steps: 20, max_tokens_per_turn: 200000, timeout_s: 600 }
```

No shell for anyone, and other folders than `./workspace`:

```yaml
command_tools: { enabled: false }
workspace:
  roots: ["./workspace", "~/Documents/projects"]
```

An empty `roots` list means no limit at all, which is rarely what someone wants.

Fewer questions. This opens a door, so name it to the user first:

```yaml
file_ops_tools: { ask_all_writes: false }
egress: { auto_approve: ["status.example.com"] }
```

With the first line, creating a file no longer asks; replacing, editing, moving and deleting still do.

## MCP servers

```yaml
mcp:
  clients:
    - { id: files, command: npx, args: ["-y", "@modelcontextprotocol/server-filesystem@2.6.0", "/home/me/notes"] }
    - id: tracker
      transport: http
      url: https://mcp.example.com/mcp
      headers: { authorization: "Bearer ${secret:TRACKER_TOKEN}" }
      tools:
        create_issue: { permission: approval_required }
        delete_issue: { permission: never }
```

Name an exact version of a server that npx starts, as above, so that a new release does not run unseen
(`npm view <package> version` shows the newest). Tools that do more than read ask first until the server has `trust: reviewed`. From Claude Desktop or Cursor:
`agento mcp import <file>` takes the servers over and moves their keys into the secret store. With dozens of tools, add
`tools: { deferred: { enabled: true } }`, so that they are loaded when needed.

When several people use the agent, a server can learn who is asking. Choose the `auth` by what that server understands:

| `auth` of the server | What it gets |
|---|---|
| `{ mode: identity }` | A token the agent signs, naming the person. For a server the company can change. Needs `server.public_url` |
| `{ mode: forward, from: x-user-token, header: x_token }` | The token the company's own page sent with the message |
| `{ mode: oauth, per: user }` | Each person connects their own account, for example a calendar. Their role needs `connections:own` |
| `{ mode: oauth_client, … }` | A token for the agent itself from a login server |

Read `how-to/mcp.md` before you set one up. A signed-in customer may only use tools that `trust.untrusted_tools` of the agent
names.

## Documents

```yaml
knowledge:
  bases:
    - id: handbook
      description: How our team works, including holidays, expenses and tools
      sources: [knowledge/handbook]
      watch: true
```

The agent decides by `description` when to look there. It reads text files; convert PDF and Word first.

Documents are added by copying them into that folder on the agent's computer. The web app and the API have no upload for them,
so do not send the user there. Make the folder before the agent starts: a folder that is missing then is not watched until
the next start. `watch: true` reads new files within seconds; without it, a restart does.

## Skills and plugins

A skill for the agent is a folder in the instance: `skills/<name>/SKILL.md`, with `name` and `description` at the top. It is
found without a setting.

Plugins are optional parts, such as pictures, voice or a full-screen terminal. `agento plugin list` shows them and
`agento plugin add <name>` installs and turns one on (a download, so ask first). Some cost money per use.

## Helper agents

```yaml
agents:
  catalog:
    - id: assistant
      sub_agents: { allowed: true, specs: [researcher], max_concurrent: 2 }
    - id: researcher
      description: Finds facts in the workspace and reports them
      instruction: You find facts in the files you are pointed to. Report what you found and in which file.
      tools: { groups: [file_ops, utility], modes: [r] }
```

## Events from other systems

```yaml
notifications:
  enabled: true
  sources:
    - name: github
      type: webhook
      secret: "${secret:GITHUB_HOOK}"
      instructions: Summarise the new issue in one sentence.
```

The other system posts to `/api/v2/hooks/github` and signs the body with the secret (HMAC-SHA256, as GitHub does). What
arrives is outside text, so the agent gets reading tools only.

## Server and website

Choose the profile first, because it sets the safety rules: `personal`, `server_bot` (day and night on a server),
`public_chatbot` (visitors of a website), `sandbox` (others try it), `team_node` (agents that talk to each other).

```yaml
profile: public_chatbot
agents:
  catalog:
    - { id: kb_reader, instruction_file: agents/shop.md, budget: { max_steps: 8 } }
knowledge:
  bases:
    - { id: shop, description: "Opening hours, delivery and returns", sources: [knowledge] }
server:
  cors_allow_origins: ["https://www.example.com"]
  allowed_hosts: ["chat.example.com"]
```

OneAgento speaks plain HTTP: HTTPS comes from a proxy in front, whose address goes into `server.trusted_proxies`. Do not turn
shell or file tools on for a public agent. Before you go further, read `how-to/server.md` and `how-to/public-chatbot.md` in
the documentation of the installed version.

Any setting can come from the environment instead: `AGENTO__LOGGING__LEVEL=debug`. It wins over the file.

## People sign in

With an account at Google, GitHub or the company's own login server. The user creates the "client" there and enters the
callback address `<server.public_url>/login/callback/<provider>`, here with `google` at the end; the secret goes in with `agento secrets set`.

```yaml
server:
  public_url: "https://agent.example.com"
auth:
  providers:
    google:
      kind: oidc
      issuer: "https://accounts.google.com"
      client_id: "1234-abc.apps.googleusercontent.com"
      client_secret: "${secret:GOOGLE_CLIENT_SECRET}"
  authenticators:
    - { type: operator_token, role: operator }
    - { type: login, role: staff, who: { domains: [example.com] } }
  roles:
    staff: { scopes: ["chat:send", "sessions:own"] }
```

`who` decides who gets in, so confirm it with the user. With `who: anyone`, the role must name a limited agent (`agent: …`), or
the server refuses to start. For tokens a company already has (`jwt`, or `ask_url` for its own user service), read
`how-to/sign-in.md`.

## Their system sees the messages

`before_store` checks what people write, `before_answer` what the agent says, `after_store` sends copies.

```yaml
message_hooks:
  - name: privacy
    when: before_store
    url: "https://api.example.com/agent-messages"
    auth: { mode: signature, secret: "${secret:HOOK_SECRET}" }
    on_error: refuse
  - name: records
    when: after_store
    url: "https://api.example.com/agent-messages"
    auth: { mode: signature, secret: "${secret:HOOK_SECRET}" }
```

`on_error` is required for the two checks, and it is the user's choice: `refuse` means nobody can chat while their system is
down, `allow` means messages pass unchecked. A mistake in an entry refuses every message. Everything people write goes to that
address, so name it to the user first. `agento auth new-secret` makes the secret. Details: `how-to/message-hooks.md`.

## When something does not work

| What happens | Look at |
|---|---|
| A change has no effect | Restart or reload. Then `agento config explain <path>`: does `layer` say something other than `file`? An environment variable or an earlier runtime change wins over the file |
| New documents are not found | Is the folder one of the `sources`, and was it there at the start? `watch: true`? PDF or Word? |
| Every message is refused | `agento doctor`: a mistake in `message_hooks`, or the checking system does not answer |
| "unknown setting" | Misspelt, or not in this version: search `config.reference.yaml` |
| All settings seem gone | The YAML cannot be read: `agento validate` names the line |
| "secret … is not set" | The name in `${secret:…}` must match `agento secrets list` |
| The model does not answer | The model name still exists? The key is valid? A free model may be overloaded: add a `fallback` |
| The bot is silent | `agento run` is running? Chat id allowed? Another program with the same token? |
| A schedule did not run | The agent was off (`agento chat` alone ends when it is closed, `agento run` keeps going), or the timezone is wrong |
| A schedule ran, but no message came | `notify_router.routes.info` names a channel? `agento doctor` says which work. On macOS, notifications must be allowed for *Script Editor* |
| "this instance is running" | That command needs a stopped agent, or edit the file and restart |
