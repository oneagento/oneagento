# Choose models

`agento setup` lists the models of your provider, tries the one you choose and writes the settings. Run it again to change to
another model. The rest of this page is for doing it by hand, or for more than one model.

Three lists work together: `providers` say where models come from, `models` name the ones you use, and
`positions` give them jobs.

```yaml [agento.yaml]
providers:
  - { id: openrouter, type: openrouter, api_key: "${secret:OPENROUTER_API_KEY}" }
  - { id: local, type: ollama }
models:
  - { id: main, provider: openrouter, model: "nvidia/nemotron-3.5-lightning:free" }
  - { id: small, provider: local, model: "qwen3:8b" }
  - { id: embed, provider: local, model: nomic-embed-text, kind: embedding }
positions:
  agent: main
  summarizer: small
  embedding: embed
```

| Position | What it does | When unset |
|---|---|---|
| `agent` | Talks and uses tools | It cannot answer |
| `summarizer` | Shortens long conversations | The agent's model |
| `heartbeat` | Check-ins without you | The agent's model |
| `embedding` | Finds memories and documents by meaning | Search is by words only |
| `judge` | Scores test cases | The summarizer's model |

A change applies from the next message. The [settings reference](../reference/settings.md) lists every provider type. A
service that speaks the OpenAI protocol works with `type: openai-compatible` and its `base_url`.

## Use a model on your own computer

Install [Ollama](https://ollama.com), pull a model that supports tools, and use `type: ollama` as above. No key is
needed. The agent sends tool descriptions with every message, so a small model with a small window may struggle.

Ollama cuts long prompts off without saying so. Give it room for at least 16K tokens: the context length in the settings of
its app, or `OLLAMA_CONTEXT_LENGTH=16384` where you start it.

## Keep answering when a provider fails

```yaml [agento.yaml]
providers:
  - { id: openrouter, type: openrouter, api_key: "${secret:OPENROUTER_API_KEY}" }
  - { id: local, type: ollama }
models:
  - { id: main, provider: openrouter, model: "nvidia/nemotron-3.5-lightning:free", fallback: [small] }
  - { id: small, provider: local, model: "qwen3:8b" }
positions:
  agent: main
```

Short failures are tried again first. When they go on, the models in `fallback` take over, in order.

## Another model for one agent

```yaml [agento.yaml]
providers:
  - { id: local, type: ollama }
models:
  - { id: main, provider: local, model: "qwen3:32b" }
  - { id: small, provider: local, model: "qwen3:8b" }
positions:
  agent: main
agents:
  catalog:
    - { id: sorter, instruction: You sort incoming mail., model: { id: small } }
```

## See which window it thinks a model has

Long conversations are shortened before they fill the model's window, so the size matters:

```bash
curl -s -H "Authorization: Bearer $TOKEN" $API/api/v2/models/windows
```

It is asked from the provider when possible. If the number is wrong, set `context_window` on the model.
