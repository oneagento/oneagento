# ADR 0033 — `agento eval`: an agent against its cases, in a throwaway instance (P8-05)

Date: 2026-12-25 · Status: **Accepted** (recommended option, owner's standing go-ahead) · Spec 17 ISS-046

## Decision

- **Part of the CLI** (`packages/cli/src/eval`), not a package of its own: it needs `createApp`, and nothing else does.
- **Each run boots a real instance** in a temporary folder instead of mocking parts, so a case tests what people
  get: prompt, tool policy, approvals, memory. An allow-list of config sections is carried over; what is not
  on it (bots, servers, stored data, their keys) cannot come along by accident.
- **Checks on what happened come first**: tools called and refused, approvals asked for, files, words. A model as
  judge is there for what cannot be said that way, and only when a case asks for it.
- **Runs go one after the other.** Free and small models limit how fast they may be asked.
- **`positions.judge`** is a new, optional position. Unset, the summarizer's model judges, else the agent's.
- Knowledge bases are carried since 2026-12-25, read from where they are and indexed for each run. MCP servers and
  plugins are not. A case can configure MCP servers itself.

## Consequences

A case that passes once can fail the next time. `--repeat` and `--min-pass` make that visible instead of
hiding it. The repository's own checks never depend on a live model.
