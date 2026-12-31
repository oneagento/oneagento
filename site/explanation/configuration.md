# Where a setting comes from

A setting can be written in five places. A later one wins over an earlier one:

1. **Built-in default.** Chosen to be safe: only your own computer can reach the agent, and risky features are off.
2. **Profile.** A ready-made set for one kind of agent, such as `public_chatbot`.
3. **`agento.yaml`.** What you write.
4. **Environment.** `AGENTO__SERVER__PORT=8080`, useful on servers.
5. **Changes while it runs.** From an app, the API, or `agento config set`.

To see what is in effect and why:

```bash
agento config show --source
agento config explain server.port
```

## How they are put together

Groups of settings are merged: if a profile sets `server.host` and you set `server.port`, both count. Lists whose entries have an
`id`, such as models and agents, are merged entry by entry. That is why this gives the built-in agent a prompt and leaves
the rest of it alone:

```yaml [agento.yaml]
agents:
  catalog:
    - { id: assistant, instruction_file: agents/assistant.md }
```

All other lists are replaced as a whole.

## Changes while it runs

```bash
agento config set logging.level debug
agento config unset logging.level
agento config reset
```

While the agent runs, these commands ask it, so a change is in effect at once and you see what it really uses.

These changes are stored in the database with who made them, and `agento.yaml` stays as you wrote it. If you later change
the same setting in the file, the file wins and the old change is dropped. Otherwise an experiment from last month would quietly
hide your new value.

Some settings work at once, others from the next message or after a restart. The
[settings reference](../reference/settings.md) says which, and `config set` tells you.

## Changing the file while it runs

A running agent does not look at the file by itself: you may be in the middle of writing. When you are done:

```bash
agento config reload
```

It reads the files again and says what is different now and what needs a restart. If a file cannot be read, nothing changes and the
settings from before stay in use.

## Fixing settings in place

Whoever may change settings could also open doors. `locks` closes that way: a locked setting can only be changed in the
file.

```yaml [agento.yaml]
locks: ["auth.**", "server.**"]
```

The profiles for public use lock such settings already. With `locks: ["**"]`, the agent is exactly what the files say.

## Mistakes

A setting that cannot be read never stops the agent. It falls back to its default, and you are told the line and the
likely spelling. For anything about safety, the fallback is the strict side: a misspelt switch turns a feature off, never on.

`agento validate --strict` fails on any mistake, which makes it a good check before you deploy.

## Secrets

Settings only hold the name of a secret, `${secret:NAME}`. Its value is looked up when it is needed: first in the environment
(`NAME`, or a file named by `NAME_FILE`), then in `secrets.env` in the instance folder. So `agento.yaml` can be shared and
kept in git.
