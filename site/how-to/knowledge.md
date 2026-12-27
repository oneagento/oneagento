# Answer from your documents

A **knowledge base** is a set of files that the agent searches before it answers, and cites.

```yaml [agento.yaml]
knowledge:
  bases:
    - id: handbook
      description: How our team works, including holidays, expenses and tools
      sources: [knowledge/handbook, ~/Documents/policies.md]
      watch: true
```

- `sources` are files and folders. Relative paths start at the instance folder.
- `description` matters: the agent decides by it when to look there.
- `watch: true` picks up changed files within seconds.

It reads text files, with Markdown split by headings. Convert PDF and Word files first.

## Search by meaning

Without an embedding model, search is by words: "time off" does not find "holidays". Add one:

```yaml [agento.yaml]
providers:
  - { id: local, type: ollama }
models:
  - { id: main, provider: local, model: "qwen3:8b" }
  - { id: embed, provider: local, model: nomic-embed-text, kind: embedding }
positions: { agent: main, embedding: embed }
```

If you change the embedding model later, stop the agent and run `agento memory reindex`.

While the embedding model does not answer, nothing is lost: documents are still read, and search goes by words. The agent
knows that it may have missed something, `/health` names the problem, and the missing parts are added when the model is back.

## Check what it finds

```bash
curl -s -H "Authorization: Bearer $TOKEN" $API/api/v2/knowledge
curl -s -H "Authorization: Bearer $TOKEN" "$API/api/v2/knowledge/search?q=how%20many%20holidays&top_k=3"
```

The first shows files, passages and problems for each base. The second is the search the agent does; its `notices` say when
a base was searched by words only, is still being read, or could not be searched. If the right passage is
not there, the agent cannot find it either: reword the document, or set `chunk_size`.

## Give each agent its own documents

```yaml [agento.yaml]
knowledge:
  bases:
    - { id: public, description: What customers may know, sources: [knowledge/public] }
    - { id: internal, description: Notes for the team, sources: [knowledge/internal] }
agents:
  catalog:
    - { id: support, instruction: You help customers., knowledge: [public] }
```

An agent without a `knowledge` line may search every base.
