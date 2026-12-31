# OneAgento

One agent runtime for Node.js that you configure into the agent you need: a private assistant on
your own machine, a public chatbot, a 24/7 server bot, a sandbox, or one agent in a team.

- **Configured, not coded.** One `agento.yaml` picks a profile, models, tools and permissions. Most
  settings can also be changed while it runs; a profile can lock the ones that must not.
- **Safe by default.** Risky tools ask first, files stay in a workspace, visitors get read-only
  tools, and `agento security check` finds dangerous combinations.
- **Many ways in.** Terminal, web app, HTTP and WebSocket API, Telegram, Discord, MCP, other agents (A2A and
  P2P).
- **Runs anywhere.** One process with SQLite, or several with Postgres and Redis.

It is the successor of the Python AgentO, rebuilt from the ground up. The command is still called `agento`.

**This is a trial version.** It works, but details can still change before 1.0. Please
[tell us](https://github.com/oneagento/oneagento/issues) what does not work for you.

## Try it

Needs Node.js 22.18 or newer.

```bash
npm install -g oneagento@next      # the command is called agento

agento setup                       # choose a model, try it, and add the web app or Telegram
```

It asks a few questions and ends in a chat. A free key from [OpenRouter](https://openrouter.ai/keys) is enough, and with
[Ollama](https://ollama.com) you need none. After that:

```bash
agento chat                        # talk to it here
agento run                         # keep it running, for the browser, Telegram and reminders
agento doctor                      # what is ready, and what is missing
```

Everything is in one readable file, `agento.yaml`. `agento setup` says where it is; with `--here` it keeps the agent in the
folder you are in. To write the file yourself, start with `agento init`.

In Docker:

```bash
docker run --rm -p 127.0.0.1:14014:14014 -v agento-data:/data ghcr.io/oneagento/agento:1.0.0-rc.5
```

Complete setups for Docker Compose: a private agent [with Ollama](deploy/ollama/compose.yaml), a website chatbot
[behind Caddy](deploy/website/compose.yaml), and a server bot [on Postgres](deploy/postgres/compose.yaml).

## Documents

| Where | What |
|---|---|
| [site/](site/index.md) | The documentation: [your first agent in 10 minutes](site/tutorial/first-agent.md), [guides](site/how-to/index.md), [every setting](site/reference/settings.md), and how it works. `npm run docs:install && npm run docs:dev` shows it in a browser |
| [examples/](examples/README.md) | Five complete agents to copy |
| [skills/](skills/README.md) | A skill for Claude Code that sets up and changes your agent for you, with ten more ready-made agents |
| [SECURITY.md](SECURITY.md) | How to report a vulnerability |
| [docs/openapi.yaml](docs/openapi.yaml), [docs/asyncapi.yaml](docs/asyncapi.yaml) | The HTTP API and the live channel |
| [docs/architecture/](docs/architecture/README.md) | The design, the decisions (ADRs) and the threat model |
| [docs/RELEASING.md](docs/RELEASING.md) | How a version is released |

## Working on it

```bash
npm install
alias agento="node $PWD/packages/cli/bin/agento.mjs"   # run it from the sources
npm run check      # types, lint, layers and tests
npm run openapi    # after changing a route, an event or a request body
npm run web:build  # the pages of the web app (plugins/web), once before you turn that plugin on
```

`packages/` holds what every OneAgento has, `plugins/` what you can add, and `tools/` the checks and the
load tests.

## Licence

[MIT](LICENSE)
