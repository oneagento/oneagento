# ADR 0031 — No group-wide tool overrides and no named tool presets

Date: 2026-12-25 · Status: **Accepted** (owner, #79) · Spec 06 D-03 and D-04

## Context

Python's `tool_policy` could change the approval rule of a whole tool group (`overrides` with
`group:`) and define named tool lists (`presets`) for agents to reuse. Node has neither. It has:
- `mcp.clients[].tools` and policy packs, which set the rule of each MCP server's tools;
- fixed rules on built-in tools;
- a tool selector written on each agent (`agents.catalog[].tools`).

## Decision

Drop both for good.
- A group-wide override can loosen the approval of many tools with one line, including tools added
  to the group later. Per-tool rules do not have that failure mode.
- A named list hides what an agent may use behind a second place in the config. `extends` already
  shares a selector between agents.
- `deny_unclassified` is moot, because every Node tool is classified. `rebind_mode` was dropped earlier.

## Consequences

- `agento migrate config` warns, naming what it leaves out, when a Python configuration sets
  `tool_policy.overrides` or `tool_policy.presets`.
- Someone who tightened a built-in tool in Python removes it from the agent's selector instead.
