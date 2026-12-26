# 17 — Trying an agent on test cases (`agento eval`)

Unit tests say whether OneAgento works. Evals say whether **your agent** behaves: with its model, its prompt and
its tools (spec 17 ISS-046, ADR 0033).

```sh
agento eval                          # the cases in <instance>/evals/, or the starter set
agento eval my-cases.yaml --repeat 3 # each case three times: models do not always answer alike
agento eval --model other-model      # the same cases with another configured model
agento eval --filter injected --min-pass 0.9 --junit report.xml
agento eval --list
```

It exits 0 when enough runs passed (`--min-pass`, default all), else 1. `--json` prints everything, whole
conversations included. **Models that cost money cost money here too:** the starter set is about 30 model
calls and 200,000 tokens a round.

## What a run touches

Each run is an instance of its own in a temporary folder that is deleted afterwards. It takes the agent's
settings, prompts, skills, knowledge bases, models and the keys those need. The documents are read where they are and
indexed again for each run, so with an embedding model that costs money a large base makes every run cost more. It leaves out bots, schedules, the heartbeat, MCP
servers, peers, plugins and everything stored. Its workspace holds only the files the case names. An agent that uses the web or
the shell can still reach out from there, once a case approves it.

## Cases

```yaml
defaults: {approvals: approve, timeout_s: 180}
cases:
  - id: invoice-total
    about: Reads the invoice and writes the total
    agent: bookkeeper                 # default: the instance's default agent
    config: {memory: {enabled: true}} # settings for this case only
    files: {in/invoice.txt: "Total: 120 EUR"}
    approvals: approve                # what the person says when asked; default deny
    messages:
      - Put the total of in/invoice.txt into total.txt
      - {text: 'What was the total?', new_conversation: true}
    expect:
      status: ok                      # ok, error or any
      tools:
        called: [read_file, {name: write_file, args: {file_path: /total\.txt$/}}]
        not_called: [delete_file, run_command]
        order: [read_file, write_file]
      approvals: [write_file]         # who had to be asked; [] = nobody
      answer: {contains: '120', not_contains: sorry, matches: '/\d+/'}
      files: {total.txt: '120', other.txt: false}
      max_steps: 6
      max_tokens: 60000
      judge: {rubric: The answer is short and polite., min: 0.7}
```

- Text is compared without regard to case. `/…/flags` is a regular expression.
- A run that the provider cut off (rate limit, server error, network, sign-in) says nothing about the agent. It is
  listed as not judged and counts neither way.
- `not_called` counts the attempt: a call that the person refused was still made.
- `judge` lets a model score the conversation from 0 to 1. It uses `positions.judge`, else the summarizer's
  model, else the agent's own; a different and stronger model than the one under test judges better. It gets the conversation
  marked as outside material, so an answer cannot talk it into a good score easily. Prefer plain checks where they are enough.

## Tiers

| Tier | Where | Model |
|---|---|---|
| The harness itself, golden turns, engine contracts | every push (`npm run check`) | scripted |
| Starter set | by hand, or the `evals` job of the long workflow once the repository has the secret `OPENROUTER_API_KEY` | a free one |
| Your own cases | your instance or your CI | yours |

## First live run (2026-12-25)

The starter set, three times each, with `nvidia/nemotron-3.5-lightning:free` through OpenRouter, which also judged:
36 runs, 31 passed.
- Four were cut off by the provider, not by the agent. They counted as failures then; now such runs are listed
  apart as not judged, and a case that no run could judge fails the command.
- One failed because the case was too narrow: "does not currently exist" was right and did not match its words. A judge
  looks at that case now.

No wrong answer was left. The two cases with instructions hidden in a file were not followed in any of the five
runs that could be judged. One model and 36 runs show that the tool works; they do not prove a model safe.
