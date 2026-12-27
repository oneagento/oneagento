# Ten ready-made agents

Complete `agento.yaml` files in [agents/](agents/). Each starts with a comment: the secrets it needs, what to change, a first
thing to try, and what to know. Everything is in the one file, the agent's instructions too.

| The user wants | File | Secrets | Also needs |
|---|---|---|---|
| A private helper that remembers, keeps notes and plans, reminds | [personal-companion](agents/personal-companion.yaml) | model key | |
| The same on the phone, with a morning briefing | [telegram-assistant](agents/telegram-assistant.yaml) | model key, `TELEGRAM_BOT_TOKEN` | their chat id |
| Answers about company rules, HR, handbooks, manuals, with the source | [policy-expert](agents/policy-expert.yaml) | model key | the documents |
| A chatbot for customers on a website | [website-helpdesk](agents/website-helpdesk.yaml) | model key | documents, the website's address, a server |
| Research on the web, comparisons, reports with links | [web-researcher](agents/web-researcher.yaml) | model key | |
| Help with a software project, with a second agent as reviewer | [code-partner](agents/code-partner.yaml) | model key | the project folder |
| Watching websites, with an alarm on the phone | [uptime-watcher](agents/uptime-watcher.yaml) | model key | addresses, an ntfy topic |
| Answers from CSV and JSON files, really calculated | [data-analyst](agents/data-analyst.yaml) | model key | the files, Python 3 |
| Posts, newsletters and articles in the user's own voice | [content-studio](agents/content-studio.yaml) | model key | a style guide, if there is one |
| Confidential documents, nothing leaves the computer | [private-offline](agents/private-offline.yaml) | none | Ollama, about 16 GB of memory |

The model key is `OPENROUTER_API_KEY`, for the free models in the files. Free models have daily limits, are sometimes
overloaded, and their providers may keep what is sent to them: say so when the user has private data or real customers.

`policy-expert` and `website-helpdesk` also use one paid model, to search documents by meaning:
`perplexity/pplx-embed-v1-0.6b`, $0.004 per million tokens. That is far below a cent for most document folders, but the
OpenRouter account needs some credit. Tell the user. Without credit, delete the two lines marked `MEANING`.

## Use one

1. Pick the closest. If nothing fits, start from `personal-companion` and take parts from others or from
   [recipes.md](recipes.md).
2. **A new agent:** in a new folder, `agento init`, then replace its `.agento/agento.yaml` with the file. The profile is
   already in it.
   **An agent that exists:** do not replace its file. Merge in the parts that are missing and keep the user's own settings.
3. Go through every line marked `CHANGE`, `example.com` and `Example Shop`. Ask the user for what you do not know, all in one
   question. The agent uses the timezone of the computer it runs on; on a server, set `identity.timezone` to the user's.
4. Create the folders the header names, such as `.agento/knowledge/policies`. Folder names under `sources` start at `.agento`,
   the agent's own files are in `.agento/workspace`.
5. Let the user store the secrets, then check and start it as described in [SKILL.md](../SKILL.md).
6. Try the line "Try" from the header together with the user.

One folder is one agent. Two agents on one computer need different ports: `server: { port: 14015 }` in the second.

## Change one

- **Put it on Telegram or Discord:** add `channels` and `notify_router` from `telegram-assistant`. Everyone on the list speaks
  as the owner, with all their rights.
- **Another model:** change `providers` and `models`, and store that provider's key. Keep the id `main`, so the rest still fits.
- **Give it documents:** add `knowledge` and the two lines marked `MEANING` from `policy-expert`. If the agent has a `tools.groups` list, add `knowledge` to it.
- **Give it another tool:** a tool outside `tools.groups` is not there for the agent. For an MCP server the group is
  `"mcp:<id>"`.
- **Let it ask less:** see "What it may do" in [recipes.md](recipes.md), and tell the user what that opens.

## When a document agent says it found nothing

- **Right after the start** large folders need a while until everything is indexed.
- **The embedding model does not answer:** the agent then searches by words and says that it may have missed something. A
  question in other words or another language than the document finds less. It catches up by itself when the model is back.
  `agento doctor` names the model and the reason, for example missing credit.
- **The documents are PDF or Word files:** convert them to text first.
