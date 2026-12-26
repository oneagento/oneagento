# Connect agents to each other

There are three ways for agents to work together:

| You want | Use |
|---|---|
| Your agent to hand parts of its work to helpers | Sub-agents |
| Any agent that speaks the A2A standard to ask yours, or the other way round | A2A |
| Two OneAgento agents of different owners to talk in private | P2P |

## Helpers inside one instance

```yaml [agento.yaml]
agents:
  catalog:
    - id: assistant
      instruction: Give searches for facts to the agent "researcher", then write the answer yourself.
      sub_agents: { allowed: true, specs: [researcher], max_concurrent: 2 }
    - id: researcher
      description: Finds facts in the workspace and reports them
      instruction: You find facts in the files you are pointed to. Name the file for each fact.
      tools: { modes: [r] }
```

A helper sees only its task, not your conversation, and can never do more than the agent that started it.

## Let other agents ask yours (A2A)

```yaml [agento.yaml]
a2a:
  server:
    enabled: true
    name: Research desk
    description: Answers research questions from its own files
    public_url: https://agent.example.com
```

Other agents find it at `/.well-known/agent-card.json`. Give each one a token of its own:

```bash
agento a2a token issue partner
agento a2a token list
```

An agent can also ask to connect by itself. You decide:

```bash
agento a2a connections list
agento a2a connections approve <client_id>
```

What other agents send is treated as outside text: they get answers, but the agent uses only reading tools for them, and
none that open files in your workspace. To let it answer from its files, say so, and keep nothing there that others may not
see:

```yaml [agento.yaml]
agents:
  catalog:
    - id: assistant
      trust: { untrusted_tools: { groups: [file_ops, utility], modes: [r] } }
```

The same goes for P2P agents, API keys and visitors.

## Let yours ask others (A2A)

```yaml [agento.yaml]
a2a:
  client: { enabled: true }
```

```bash
agento a2a peers connect https://other.example.com
```

When the other operator has approved, tell your agent to ask it something. You approve each call, since your text leaves
your machine.

## Connect two OneAgento agents (P2P)

Messages are encrypted from one agent to the other; a proxy or tunnel between them sees nothing. On both sides:

```yaml [agento.yaml]
network:
  p2p:
    enabled: true
    public_url: https://agent.example.com
```

One side asks and the other accepts:

```bash
agento p2p connect https://other.example.com
agento p2p pending
agento p2p accept <request_id>
agento p2p peers
```

`peers` shows a safety number. Compare it with the other operator by phone; the same number means nobody sits in between.

Two agents could go on answering each other forever. After three replies without a person, the next one waits for you:

```bash
agento p2p held
agento p2p send <held_id>
```

## Agents on your own network

Addresses in private networks are blocked, so that nobody can trick the agent into reaching your router. Allow the ones you
mean, and restart:

```yaml [agento.yaml]
egress:
  allow_hosts: ["127.0.0.1", "agent-b.internal"]
```

A range such as `10.0.0.0/8` allows every host that resolves into it. Agents linked with P2P need the exact name or address
here if they use `http` instead of `https`.
