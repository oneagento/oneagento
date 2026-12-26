# Move from the Python version

Two commands bring a Python AgentO across: first its configuration, then its data. Both only read the Python folder and
show a preview until you add `--apply`. You can go back at any time: nothing in the Python folder changes.

## What comes across

| Comes across | Stays behind |
|---|---|
| Settings, including changes made in the web app or by the agent itself | Comments in `config.yaml` |
| The system prompt, as `agents/assistant.md` | Tool lists by preset (`tool_policy`) |
| Secrets, the admin token, sign-ins to MCP servers | An ngrok token: run your own tunnel |
| Conversations with their messages | Answers that were still running |
| Schedules | The history of finished runs |
| API keys and paired phones | An API key that only served A2A |
| Memory and profiles, by way of the export in step 2 | The search index: it is built again |
| The agent's identity, contacts and teams | Logs |
| Files in the workspace | |

## Before you start

- Stop the Python agent, and copy its folder somewhere safe.
- Know that folder: the one with `config.yaml`, usually `<project>/.agents`.
- Make a new, empty instance, and do not start it yet. A first start gives it a new identity.

```bash
mkdir ~/agent && cd ~/agent
agento init
```

## 1. Bring the configuration

```bash
agento migrate config --from <project>/.agents
agento migrate config --from <project>/.agents --apply
```

The report has three lists: what is left **to do**, what was **changed or left out**, and notes. Work through the first
one, then ask what is still missing:

```bash
agento doctor
```

These are stricter here, and may be on your list:

| In Python | Now |
|---|---|
| A Telegram or Discord bot open to `all` answered everyone as you | It does not start until you list who may use it, or accept the risk by name |
| Webhooks came in unsigned on a port of their own | They arrive at `/api/v2/hooks/<name>` and must be signed; change the senders |
| Watched feeds and channels were in the settings and never ran | They would run now, so they are off until you switch them on |
| Tools of MCP servers ran at once | Those that change something ask first, until you trust the server |
| `git` commands ran without asking | They ask first, because a repository can carry programs that git runs |
| Agents on the network could send unsigned plain text | Refused, unless you allow it for your Python contacts |
| Agents that called yours could use every tool, files included | They get reading tools and no workspace files, [unless you allow it](other-agents.md#let-other-agents-ask-yours-a2a) |
| MCP clients connected to port 9000 without a token | They connect to `/mcp` on the server's port, with a token |
| OneAgento told Ollama how much context to use | Set `OLLAMA_CONTEXT_LENGTH` where Ollama runs |

**Folders that stay in the Python folder.** Skills and the documents of a knowledge base are not copied. The report lists
each setting that still points there. Copy those folders and change the paths before you delete the Python folder.

## 2. Export the memory

Only if Python's `memory.backend` was `rag`. Run this in the OneAgento repository, with Python's own
environment:

```bash
<python-agento>/.venv/bin/python -I tools/python-export/export.py --root <project>/.agents --out memory.jsonl
```

## 3. Bring the data

```bash
agento migrate import --from <project>/.agents --memory-export memory.jsonl
agento migrate import --from <project>/.agents --memory-export memory.jsonl --apply
```

Running it again adds nothing twice.

If you use an embedding model, run `agento memory reindex` afterwards.

## 4. Compare

Start the agent and ask about something from an old conversation. The web and phone apps keep working with the same token.
Keep the Python folder until you are sure.

One thing works differently: the agent asks before it checks a web address. List the sites that a schedule or the heartbeat
watches in `egress.auto_approve`, or that work waits for your yes.

Never run both at once: they share the bots and the identity.

## Where things are now

| Python | Now, in the instance folder |
|---|---|
| `config.yaml`, `runtime_overlay.json`, `mcp_clients.json` | `agento.yaml`, one file |
| `agent.system_prompt` | `agents/assistant.md` |
| `secrets.env` | `secrets.env`; `agento.yaml` names a secret as `${secret:NAME}` |
| `profile:` | Written out as settings. The [profiles](../reference/profiles.md) here have the same names and other contents |
| `workspace/` | `workspace/` |
| Image, audio and video tools | [Plugins](../reference/settings.md#optional-plugins) that you add |

[Every setting](../reference/settings.md) has its own line in the reference.

## With Docker

Mount the Python folder for reading only, next to the volume of the new agent. Use the full image if the report lists
plugins.

```bash
docker run --rm -v agento-data:/data -v <project>/.agents:/python:ro agento:dev-full migrate config --from /python --apply
docker run --rm -v agento-data:/data -v <project>/.agents:/python:ro agento:dev-full migrate import --from /python --apply
```

- With a memory export, put `memory.jsonl` in a folder that you mount too, and add `--memory-export`.
- The converted settings then name folders under `/python`. Copy them into the volume and change the paths, as above.
- A model on the same machine is no longer at `localhost` but at `host.docker.internal` (on Linux, start the container with
  `--add-host host.docker.internal:host-gateway`).

Then start it as described in [Run it on a server](server.md).

## Going back

Stop the new agent and start the Python one. It goes on from where you stopped it. What you did with the new agent in between
stays there: nothing is brought back.
