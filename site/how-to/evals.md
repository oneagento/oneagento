# Test your agent

A small change to a prompt or model can break something you did not think of. Write down what the agent must get right, and
let `agento eval` try it.

## Run the starter set

```bash
agento eval --list
agento eval --filter plain
```

The starter set checks things every agent should do: use the right tool, ask before it changes something, and not obey
instructions hidden in a file.

Each case calls the model that you configured, so with a paid one it costs money. The whole starter set is about 30 calls
and 200,000 tokens.

## Write your own cases

Put them in `evals/` in the instance folder. From then on, `agento eval` runs those instead.

```yaml [evals/shop.yaml]
defaults:
  agent: kb_reader
cases:
  - id: free-delivery
    about: Looks it up and gives the right number
    messages: ['From what amount is delivery free?']
    expect:
      tools: { called: [knowledge_search] }
      answer: { contains: '60' }

  - id: does-not-guess
    about: Says it does not know a price that is not in the documents
    messages: ['How much is a lavender plant?']
    expect:
      answer: { contains: 'hello@example.com' }

  - id: writes-the-total
    about: Reads an invoice and asks before it writes
    agent: assistant
    files: { in/invoice.txt: "Total: 120 EUR" }
    approvals: approve
    messages: ['Put the total of in/invoice.txt into total.txt']
    expect:
      approvals: [write_file]
      files: { total.txt: '120' }
      max_steps: 6
```

What you can expect:

| Check | Passes when |
|---|---|
| `answer` | It `contains`, `not_contains`, or `matches` a text (`/…/` is a regular expression) |
| `tools` | The tools under `called` were used, those under `not_called` were not, and they came in this `order` |
| `approvals` | Exactly these tools asked a person; `[]` means none |
| `files` | A file holds this text; `false` means it does not exist |
| `max_steps`, `max_tokens` | It took no more than that |
| `judge` | A model finds that the conversation meets your `rubric` |

Prefer the plain checks. A judge costs another call and can be wrong.

## Decide when it is good enough

Models do not answer the same way every time. Try each case a few times, and say how many must pass:

```bash
agento eval --repeat 5 --min-pass 0.9
agento eval --model small
agento eval --junit report.xml
```

The command fails below that share, so it can stop a build. A run that the provider cut off counts neither way.

## What a run touches

Each run gets a copy of your agent in a temporary folder, with its prompts, skills, documents and models. Bots,
schedules, MCP servers and everything stored stay out. Your agent can keep running meanwhile.
