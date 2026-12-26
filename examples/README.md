# Example agents

Five complete agents, one for each profile. Each folder is an instance folder and holds only
settings and text, no code. Copy one, add a key and start it:

```bash
cp -r examples/website-chatbot ~/my-bot
agento secrets set OPENROUTER_API_KEY <your key> --home ~/my-bot
agento doctor --home ~/my-bot
agento run --home ~/my-bot
```

| Folder | What it is | Shows |
|---|---|---|
| [personal-assistant](personal-assistant/agento.yaml) | A private helper on your own computer | its own prompt, memory, a morning briefing, a skill |
| [website-chatbot](website-chatbot/agento.yaml) | Answers a shop's visitors from its documents | visitors, a read-only agent, a knowledge base, test cases |
| [server-bot](server-bot/agento.yaml) | Watches a server day and night | the heartbeat, a schedule, a signed webhook, alerts |
| [sandbox](sandbox/agento.yaml) | Lets others play without risk | paired devices, a confined agent, limits |
| [team-node](team-node/agento.yaml) | One agent among several | a helper agent, being asked by other agents (A2A), asking them |

They use a free model from [OpenRouter](https://openrouter.ai/keys). To use another, change `providers`
and `models`.

`packages/cli/test/examples.test.ts` starts every one of them from these files alone and checks
that it does what the table says.
