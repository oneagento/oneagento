---
name: oneagento-config
description: Create a new OneAgento agent from ready-made configurations, or set up, change or repair the configuration of one (the `agento` command, the `oneagento` npm package, an `.agento` folder with `agento.yaml`). Use it whenever someone wants to change what their OneAgento agent does or can do, even if they never say "config" - pick or switch models and API keys, connect Telegram or Discord, add schedules, reminders, alerts, check-ins, MCP servers, documents, skills or plugins, turn on the web app or sign in a browser or phone, change its character, timezone, permissions or what it asks before doing, put it on a server or website - and when `agento doctor` or `agento validate` reports a problem or the agent ignores a setting. Not for changing OneAgento's own source code, and not for the older Python AgentO.
---

# Configure OneAgento

One agent is one **instance folder**, usually `.agento`:

| In it | What it is |
|---|---|
| `agento.yaml` | The settings. Only what differs from the default. This is the file to edit |
| `config.reference.yaml` | Every setting with its default and an explanation. Look settings up here |
| `agents/*.md` | The character and instructions of each agent |
| `skills/<name>/SKILL.md` | Skills the agent itself can use |
| `workspace/` | The files the agent works with |
| `secrets.env`, `state/` | Keys and tokens. Do not open, print or copy them |
| `logs/`, `data/` | Private conversations. Read them only if the user asks |

## 1. Look first

Find the command, and use the same one throughout (written `agento` below):

- `node_modules/.bin/agento` exists in the project: use `npx agento`, from that project folder.
- Otherwise a global `agento`, or `docker exec <container> agento` for a container.
- Neither exists: the package to install is `oneagento@next` (until 1.0 is out, plain `oneagento` is only a placeholder).
  Do not run `npx agento` in that case, because npx would look for an unrelated package of somebody else that is named
  `agento`. Ask before installing anything.

```bash
agento version
agento doctor                 # its first line names the instance folder it uses
agento validate --strict
```

Everything here is for version **1.0.0-rc.3 or newer**. With an older one, offer to update first: the agent must be stopped,
then `agento backup <folder>`, `npm install oneagento@next` in its project folder (or the newer container image), and
`agento plugin add <name>` for each plugin `agento doctor` calls outdated.

Check that this is the folder the user means. The order is `--home <dir>`, `AGENTO_HOME`, the nearest `.agento` above the
current folder, then the user's data folder.

If the user only wants to get started, or to change the model or connect Telegram themselves, `agento setup` does it with a few
questions in their own terminal (in versions after 1.0.0-rc.3). You cannot answer it for them, because it asks for keys.

If there is no instance yet, or the user wants a new kind of agent, start from one of the ten complete configurations in
[references/agents.md](references/agents.md): personal, Telegram, company policies, website, web research, code, uptime, data,
content, and offline. `agento init --profile <name>` makes an empty one. Never
add `--force` to it on an existing instance: that overwrites `agento.yaml`.

Then read `agento.yaml`. Note problems that were there before you, so you can tell them from your own.

## 2. Find the real setting

Versions differ, and a setting from memory or from newer documentation may not exist in the installed one. So look it up:

```bash
grep -n -A25 '^channels:' .agento/config.reference.yaml
agento config explain scheduler.timezone
```

[references/recipes.md](references/recipes.md) has tested YAML for the common wishes: models, Telegram, Discord, schedules,
alerts, the web app, permissions, MCP, documents, sub-agents, website, server. Read the part you need before writing your own.

An update of the package does not renew `config.reference.yaml`. After one, run `agento init` again: it leaves an existing
`agento.yaml` alone and writes the list for the installed version.

## 3. Edit `agento.yaml`

Make the smallest change that does it, and keep the user's comments and order. What goes wrong most often:

- **Each top-level name may appear once.** Add to the existing `channels:` block. A second one makes the whole file
  unreadable, and the agent then runs on defaults.
- **Lists whose entries have an `id`** (models, providers, agents) merge with the profile entry by entry. **All other lists
  replace** what was there, so write the full list.
- **A colon followed by a space** inside a text, as in `description: Ask me: what is due?`, makes the file unreadable. Put
  such a text in quotes.
- `assistant` is the built-in agent. An entry with that id changes it; you only write what is different.
- A profile (`profile: personal`) sits under the file. See what it already sets with `agento config show --source`.
- Put long instructions into `agents/<name>.md` and point to it with `instruction_file`.

Edit the file rather than using `agento config set`. That command stores its change in the database, where the file does not
show it, and it refuses while the agent runs.

### Keys and tokens

`agento.yaml` holds only the name: `api_key: "${secret:OPENROUTER_API_KEY}"`. The user stores the value in their own
terminal, so it never passes through this conversation. Give them the command, and do not ask for the value:

```bash
agento secrets set OPENROUTER_API_KEY
```

It asks for the value without showing it. Do not add the value to the command: it would stay in the shell history.
`agento secrets list` shows which names are stored, never values. If the user pastes a key anyway, do not repeat it or write it
anywhere; suggest replacing it at the provider.

### Ask before opening a door

Defaults are strict on purpose: the agent reads text from strangers and cannot always tell it from the user's wishes. Say
in one sentence what a change exposes and get a yes before you:

- let it act without asking (`auto_approve` lists, `file_ops_tools.ask_all_writes: false`, MCP `trust: reviewed`,
  `skills.self_config_always_allow`)
- make it reachable from other computers (`server.host`, `server.public`, `a2a.server`, `network.p2p`, `pairing`)
- widen who may talk to it (chat ids, owner ids, roles) or which folders it reaches (`workspace.roots`)
- add an MCP server or plugin, which runs code with the agent's rights
- silence a warning with `security.accept_risks`

If the user asked for exactly that change, that is the yes; still tell them the consequence.

## 4. Check

```bash
agento validate --strict
agento doctor
agento security check
```

Run all of them, because each sees something else. Plain `validate` says "Valid" and exits 0 even with a misspelt setting,
which is then ignored; `--strict` fails on it. Neither notices a missing secret, a plugin that is not installed or an
instruction file that does not exist: only `doctor` does. `doctor` may exit 0 with problems, so read what it says. It should
end up at `All systems ready.`, or name only things the user still has to do, such as storing a key.

Fix what you caused. If you cannot, put the old text back and say so.

## 5. Make it take effect

**A running agent does not notice that the file changed.** `config explain` reads the file, so it shows the new value even
while the agent still uses the old one.

- **Not running:** nothing to do, the next start uses it.
- **Restart (always works):** the user presses Ctrl+C where it runs and starts it again (`agento run`, or the project's
  `npm start`). Ask before you stop an agent that you did not start: someone may be waiting for an answer or a reminder.
- **Without a restart:** with the `personal` profile, from the same computer:
  ```bash
  curl -s -X POST http://127.0.0.1:14014/api/v2/config/reload
  ```
  Use the port from `server.port`. Do this only after `validate --strict` passes, because a file that cannot be read puts the
  running agent on defaults. `"issues":[]` means it was read. `agento config explain <path>` has `impact`: `live` and
  `next_turn` settings now work, anything about a restart needs one.

A real try costs model tokens, and an agent with tools can act. Offer it, for example `agento task "Say hello"`.

## 6. Tell the user

Say what the agent does differently now, which settings changed, and what is left for them: a key to store, a restart, a
message to the bot. Report what `doctor` said, including problems that were there before.

## More documentation

Guides for the installed version: `https://github.com/oneagento/oneagento/tree/v<version>/site`, with `how-to/` by
task and `reference/settings.md` for all settings. Pages up to 1.0.0-rc.2 write some package names as `@agento/…`;
the packages are called `@oneagento/…`. `agento plugin list` prints the right names.
