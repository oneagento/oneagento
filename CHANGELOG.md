# Changelog

What changes for people who use OneAgento. The format follows [Keep a Changelog](https://keepachangelog.com), and
versions follow [Semantic Versioning](https://semver.org).

## Unreleased

The first release of OneAgento, the successor of the Python AgentO, rebuilt for Node.js. The command, `agento.yaml` and the
`.agento` folder keep their names.

### New in 1.0.0-rc.6

- **Behind an API gateway:** the sign-in type `jwt` reads the token from the header you name with `header`, so the agent knows each person by the
  signed token of the gateway. The log says why such a token was refused, and `roles_claim` also takes one text with commas or spaces. See
  "Run it behind an API gateway".
- **The web app and sign-in work under a path,** such as `https://api.example.com/support/1.0/ui/`, and when the gateway changes the Host name: pages
  from the address in `server.public_url` may call the agent. Several agents at one address each keep their own sign-in in the browser. There is a
  new guide, "Run it behind an API gateway".
- **Fixed: two agents at one address could not connect over P2P,** because each took the other for itself.
- **Models behind a gateway:** `providers[].auth` signs in with a short-lived token (`oauth_client`), a key in a header of its own, or a token
  the agent signs itself, for every provider type and every kind of model. See "Choose models".
- **Several agents in one Postgres database:** `storage.prefix: shop` keeps an agent's tables apart from those of other agents, and its names in Redis
  too. `agento doctor` says which tables are in use. A database user that may not create schemas can use one an administrator made. See "Run it on
  a server".
- **Several copies follow each other's settings:** a setting changed while the agent runs reaches all copies on the same Postgres within about two
  seconds, without a restart. Before, the others took it over at their next start.
- **Fixed: a command could delete changes made while the agent ran,** when it was started without the environment variables the agent has. Only an
  agent that starts to run does that now, for settings its file has changed since.
- **Change settings while the agent runs, also in a container:** `agento config set`, `get`, `show` and the others ask the running agent instead of
  refusing. The new `agento config reload` makes it read `agento.yaml` again and says what is different now and what needs a restart. For a
  service, the signal `SIGHUP` does the same; it used to stop the agent. See "Run it on a server".
- **Fixed: a knowledge base was empty after the agent's folder had moved,** for example after a backup was restored in another place. It still listed its
  documents, but found nothing in them. Now it keeps what it has read, and an agent that lost it reads the documents again at its next start.
- **Fixed: a mistake in `agento.yaml` could take the settings of a running agent away.** After a reload, or a change in the web app while the file was
  half written, it went on with the defaults, without your roles, sign-ins and locks. Now the settings from before stay in use, and
  `agento doctor` names the mistake. Changes made while it ran are no longer deleted either when it starts with such a file.

### New in 1.0.0-rc.5

- **Prove to other systems that it is your agent:** alert webhooks take an `auth` block. It signs each message (Standard Webhooks),
  sends a key, gets a token from a login server, or sends a token your agent signs itself. New commands: `agento auth new-secret`,
  `agento auth public-key`, `agento auth rotate-key`. See "Prove to other systems that it is your agent".
- **One public address:** `server.public_url` is used for sign-in callbacks, links, A2A, P2P and the Telegram webhook, wherever those
  have no address of their own. Its host name needs no entry in `server.allowed_hosts`.
- **People sign in with the account they have:** the new sign-in type `ask_url` asks your own user service who a token belongs to, also by
  OAuth token introspection. See "Let people sign in with their own account".
- **"Sign in with Google", GitHub, Microsoft or your company:** `auth.providers` names login servers (OpenID Connect or GitHub), `type: login`
  with `who` says who may sign in. The web app shows the buttons, and `createAgentoLogin` of `@oneagento/client` puts them on your own
  website. People stay signed in for 30 days and can sign out, here or everywhere.
- **Tool servers (MCP) can know who is asking:** `mcp.clients[].auth` has three new modes. `identity` tells the server about the person in a
  token your agent signs, `forward` passes on a token your page sends with each message, and `oauth_client` gets a token for the agent from
  a login server. With the first two each person has a connection of their own. See "Tell the server who is asking".
- **People connect their own calendar, mailbox and other accounts:** `auth: { mode: oauth, per: user }` of a tool server. The chat shows "Connect …",
  the person signs in there, and the step goes on by itself. The web app lists them under Settings → My accounts, and `createAgentoConnections` of
  `@oneagento/client` puts the button on your own website. `auth.provider` uses a login server from `auth.providers`, for one account per agent too.
- **Customers confirm their own steps:** a person with the new right `connections:own` is asked before a tool changes something with their own account, and
  only they can answer. The operator cannot do it for them any more, unless it is their own conversation.
- **Your own system sees the messages:** `message_hooks` asks an address of yours before a message is stored or an answer is shown, and it allows,
  changes or refuses it. Or it sends copies of each message, tried again for a day, and says when something was erased. For plugins there is the
  registry `message-hook`. A refused message is HTTP 422, and 503 when it could not be checked. See "Let your own system see the messages".
- **A sign-in that cannot be checked just now is 503 instead of 401** (WebSockets close with 1013), so pages keep a token that is still good.
- **Security:** a wrong or expired credential no longer falls back to `local`. A program on the computer of the agent that sends a wrong
  token gets 401; before, it was the owner. The web app drops such a token by itself.
- **Security:** credentials that arrive on public addresses are no longer looked up there.
- **For plugins:** a guide, "Write a plugin". A login provider of your own (`auth-provider`). Tools can read a token the page sent along (`ctx.pageSecret`). A sign-in can answer `{ refused: true }` or "cannot tell". Public routes use
  `await identify()` instead of `caller`.
- **Web app:** your message is shown as it was stored, for example without a pasted key. A message that is not accepted goes back into the box, with the reason.
- **Fixed:** `watch: true` of a knowledge base did nothing for folders inside the instance folder (`.agento/knowledge/…`): new and changed
  documents were only read at the next start.
- **Fixed:** web app, Settings → Raw config: a new entry in a list, for example a knowledge base, could not be saved, because fields left
  empty were sent as empty texts.
- **Fixed:** a plain text file (`text/plain`) could not be uploaded with its own type.
- **Fixed:** a message that was refused (too many, or over the daily allowance) no longer leaves an empty conversation with its first words as the title.
- **Fixed:** with two mistakes in one list of `agento.yaml` (agents, MCP servers, alert targets …), a correct entry next to them could be
  left out as well, and the message named the wrong one.

### New in 1.0.0-rc.4

- **Security:** with the `personal` profile and `server.host: 0.0.0.0`, a malicious website in a browser on the computer of the
  agent could act as you, unless `server.allowed_hosts` was set. Such requests now have to sign in. Agents that listen only on
  their own computer, the default, were not affected.
- **Stop an answer** wherever you chat: a stop button in the web app, Escape or Ctrl+C in `agento chat`, Escape in `agento tui`,
  and `/stop` everywhere. What the agent had written stays, marked as stopped, and it knows that you stopped it. Before, the web
  app had no such button, and `agento chat` read `/cancel` only after the answer was over.
- Write the next message while the agent still answers, in the web app and in `agento chat`. It is answered next.
- Stopping also works while a step waits for your permission or a helper agent works: the step is not run, and the helper stops.
- `agento chat`: Ctrl+C at the prompt leaves the chat, arrow keys bring back what you typed, and an alert no longer lands in the
  middle of the line you are typing.
- Web app: a step that failed, was refused or was stopped no longer shows a green tick; steps that wait for your permission are
  still there after a reload; the conversation stays at its end when a permission question appears.
- When another agent cancels a task over A2A, the work really stops. Before, it went on unseen.
- "Use the web app" says how to open it on your phone at home.
- **"Send me … when it is done" is no longer saved as a fact.** It is attached to the running command (`when_done`, or
  `when_command_done` for one that runs already), and the agent gets it back when the command ends. Saving a text that names a
  background command is refused with a pointer to this.
- **Notes for one conversation:** `memory_save` now asks how long to keep something, `always` or `this_conversation`. A note is
  given to the agent with every message of its conversation, survives shortening, and is deleted with it.
- `memory.facts.ask_first: true` asks you before a fact about you is saved.
- An opened alert is not sent again to the person who reads it.
- Background commands have ids such as `bg_k3f9` instead of `bg_1`, so an old id never means a new command.
- If a script or another program calls the tool `memory_save`, it now has to send `keep` as well.
- To update: `npm install -g oneagento@next`, or the new image, then `agento plugin add` again for each plugin you use. Make a
  backup first (`agento backup`). See "Back up and upgrade".

### New in 1.0.0-rc.3

- `agento setup` gets you started: it asks where your models come from, takes your key without showing it, lists the models
  (free ones first), and tries the one you choose. Nothing is saved before it has answered. Then it offers the web app and
  Telegram, and ends in a chat. Run it again to choose another model; the rest of `agento.yaml` stays as you wrote it.
- Telegram without looking up a chat id: `agento setup` shows a code, and only the chat that sends it to your bot is let in.
- `agento chat` without a model offers the setup. Before, it opened and refused every message.
- A command with a typing mistake names the one you probably meant.
- A web app: chat, approvals, scheduled tasks, logs and settings in the browser. `agento plugin add @oneagento/web`, restart,
  and open the agent's address. The same pages can be hosted on a site of your own. See "Use the web app".
- The web app can notify you: **Settings → Notifications → Turn on notifications**. Reminders and alerts then reach that browser
  also while the page is closed, until you turn it off, sign out or revoke the device. New alerts appear in the open app too.
  Tried in Chrome so far; tell us how it goes in Firefox, Safari or on an iPhone.
- `agento pair` makes a one-time code that signs in a browser or phone, for chatting only or with `--admin` for full control.
  The device gets access of its own, so the admin token stays where it is. `agento devices` lists the devices and signs them
  out. With the `personal` profile the web app needs no sign-in on the computer of the agent.
- More ways to get notified. Browsers can show alerts when your page is closed (`web_push`, for Chrome, Edge, Firefox and
  Safari); webhooks can be signed with a `secret`; and with `@oneagento/bus-redis`, alerts can go to a Redis stream or channel.
  See "Get notified".
- The agent knows what it can do. Ask it whether you can write to it on Telegram, whether it can read your calendar or how its
  memory works: it answers from its own setup (the new tool `about_myself`), says what is on, off or broken, and gives you the
  steps to turn something on. Before, it guessed. Visitors of a public chatbot are not told what is set up. Plugins can
  describe their own abilities.
- `skills/oneagento-config`: a skill for Claude Code that sets up, changes and repairs the configuration of your agent. It
  brings ten ready-made agents, for example for Telegram, company policies, a website, research and uptime. See
  `skills/README.md`.
- In the `personal` profile, a paired device on the computer of the agent now has the access it was given; before, it had
  yours. An `auth.authenticators` list of your own stays as it is; there, put `device_token` before `local`.
- `agento eval` ends after a case runs out of time while a helper agent works; before, it stayed open. The
  report says which tools were called until then.
- All packages have one name everywhere: `@oneagento/…`, in the documentation, on npm and in the container images. `plugins:`
  and `agento plugin add` still understand `@agento/…`, the name in the first documentation.
- `agento doctor` says so when `agento.yaml` changed after the running agent started. `agento validate` says what it does not
  check: keys, plugins and prompt files.

### New in 1.0.0-rc.2

- Reminders reach you when the chat is closed. The answer of a scheduled task that nobody is looking at becomes an alert, and
  with the `personal` profile alerts are notifications on your desktop (macOS, Linux, Windows). `agento chat` shows what you
  missed. Web pages and other apps get alerts live, and a plugin of one file can add a channel. See "Get notified".
- When the embedding model does not answer, documents and memories are still saved and found, by words. The agent is told that
  the search may have missed something, so it no longer says that your documents do not cover a question. The part for
  searching by meaning is added when the model is back, also for what was saved before you had one.
- Regular check-ins can check websites with the default settings. For a site that is not in `egress.auto_approve`, a check-in
  waits for your yes, up to `heartbeat.timeout_seconds`; before, it ended as done without checking. Tools you exclude for the
  default agent are excluded for check-ins too.
- The agent tells and reads times in your timezone, and schedules and quiet hours use it unless they name another. It is the
  computer's timezone, or `identity.timezone`. Before, it was UTC: set `identity.timezone: UTC` to keep that.
- A key or token pasted into a message (Telegram, Discord, GitHub, npm, model providers and others with a known format) is
  removed before the message is stored, logged or sent to a model, and the agent tells you how to store it. Passwords cannot be
  recognised. `engine.mask_pasted_keys: false` turns this off.
- `agento secrets set NAME` asks for the value without showing it, or reads it from a pipe, so it stays out of the shell
  history.

### What it can do

- **One configuration for every kind of agent:** profiles for a private assistant, a public chatbot, a server bot, a sandbox
  and a team member. Most settings can change while it runs, and a profile can lock them.
- **Ways in:** terminal, a full-screen terminal app, HTTP, WebSocket, Telegram, Discord, MCP, A2A and P2P.
- **Tools:** files, shell, web checks, memory, knowledge bases, schedules, alerts, sub-agents, skills and MCP servers.
  Pictures, speech, video, the desktop and social sources come as plugins.
- **Safe by default:** risky calls ask first, outside text gets reading tools only, private network addresses are blocked, and
  dangerous combinations of settings refuse to start.
- **Keeps going:** conversations, approvals and waiting work survive a restart. It runs as one process with SQLite, or as
  several with Postgres and Redis.
- **Checks:** `agento doctor`, `agento validate`, `agento security check`, and `agento eval` for your own test cases.

### Good to know

- A tool call with a parameter the tool does not have still runs, and the agent is told what was left out. If the call needs
  your approval, it goes back to the agent to be corrected first, so you approve what will really happen.
- MCP servers connect side by side. When two offer a tool with the same name, the first in the settings provides it.
- An approval is for the tool of the server you were asked about. If another server has that tool name by the time you answer,
  nothing runs and you are asked again.
- Two Docker images: the core, and a full one with every plugin a server can use. Both run with a read-only system and
  without privileges, and `agento` is a command in them.
- Runs on Node.js 22.18, 24 and 26. The Docker images use 26.
- `SECURITY.md` says how to report a vulnerability, and each release lists all its parts with versions and licences (SBOM).
- Three complete setups for Docker Compose in `deploy/`: with Ollama, for a website behind Caddy, and with Postgres. Settings
  and agent texts may be mounted for reading only.
- Only one agent runs on a data folder, also when two containers share it. A folder the agent may not write to is
  explained instead of ending in an error trace.
- `agento plugin add` installs OneAgento's own plugins in the version of your OneAgento. After an upgrade, `agento doctor` names a
  plugin that was left behind, and `agento plugin add` updates it. Adding a second plugin to an instance no longer fails.
- Outside content, and visitors who are not trusted, cannot make the conversation switch to another agent.
- Other agents, API keys and visitors cannot have files of the workspace read to them. An agent that should answer from its
  files needs `trust: { untrusted_tools: { groups: [file_ops], modes: [r] } }`.
- `/health` tells you when an agent's instruction names a tool that is not installed, or workers that are not connected.
- A sub-agent that ran out of time stays stopped: an approval that comes later runs nothing. A sub-agent never gets the tool that
  switches agents, and a named worker can take new work after its last question went unanswered.
- When tools are loaded on demand (`tools.deferred`), sub-agents and agents with their own list of tools see all of their tools.
  Before, they saw only the basic ones and could not load the rest. Tools in an agent's `tools.always` are always shown to it.
- A tool that refuses or cannot do what it was asked is now recorded as failed, with the reason, not as done. This also covers a task
  that another agent (A2A) failed or refused.
- An MCP tool that calls itself both read-only and destructive asks first.
- When the agent wants to move a file onto one that exists, the question says that it will be replaced.
- `egress.allow_hosts` also takes ranges of addresses, such as `10.0.0.0/8`.
- The agent asks before it opens a web address, because an address can carry data out: checking a site (`http_check`), a picture or
  sound from a link, looking up another agent, and pages through the MCP rules `fetch`. Sites in `egress.auto_approve`, such as
  `status.example.com` or `*.example.com`, need no question. Add the ones that schedules or the heartbeat watch. Files you
  attach work as before. For outside callers, a link to a site that is not listed is refused.
- A search with a pattern that would take forever ends with an error after 5 seconds, and nothing else has to wait for it.
  This covers searching files, finding files by name, and filtering the output of a background command.
- Shell commands with several wildcards in one name, `**`, or wildcards in more than two folders of a path now ask first.
- The licence is MIT.
- `/link` in a chat says "now linked to your account" only when the chat really speaks as you from then on. Otherwise it says
  which setting is missing.
- Links to files also work when the key that signs them cannot be stored; they then end when OneAgento stops, and `/health` says so.
- `agento migrate config` keeps every tool an agent had through several levels of `extends`, its MCP servers included.

- Settings from the environment: `AGENTO__PROFILE` chooses the profile, a variable for one setting wins over one for its whole
  section, names of environment variables for MCP servers keep their capitals, text that looks like a number stays text where
  text is expected, and a problem names the variable it comes from.
- Debug captures of model calls also hold the request of a call that failed, and no pictures.
- The model picker shows the context size of well-known models whose provider does not say it.

### Coming from the Python version

`agento migrate config` and `agento migrate import` bring settings and data across; see the guide
*Move from the Python version*. The report names settings that still point into the Python folder. Different on purpose:

- A chat bot that would answer everyone as you does not start.
- Other agents' requests are treated as outside text. Python trusted them.
- Tools of MCP servers that are not marked as only reading ask first, until you trust the server.
- P2P is encrypted between two Node agents. Python agents, which send plain text, need your permission.
- Webhooks must be signed.
- Secrets are named in the settings, never written there. `${VAR}` in settings is not supported.
