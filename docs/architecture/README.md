# Architecture

Status: **BUILT**. These documents are the design of 2026-11-12, corrected where the build changed it. The
decisions behind it are in [adr/](adr/); where an ADR and a design document differ, the ADR is right.

**Numbers in these documents and in the tests:** `TST-0649`, "spec 12" and names such as `SEC-V04` or `ISS-012` point to
the specification of the Python version, which this one was checked against. `P6-04` and `G7` are steps of the rebuild, and
`#118` an issue of the repository it was built in. None of these are part of this repository.

| # | Document | Covers (spec) |
|---|---|---|
| 01 | [Overview: goals, principles, layers, packages, tech stack](01-overview.md) | all |
| 02 | [Kernel and plugin model](02-kernel-and-plugins.md) | 01, 08 |
| 03 | [Configuration: pre-defined ↔ runtime](03-configuration.md) | 02, 03 |
| 04 | [Engine: sessions, actor, turns, ReAct loop, messages, events](04-engine.md) | 04, 08, 09 |
| 05 | [Tools: contract, providers, policy, approvals](05-tools.md) | 06, 07 |
| 06 | [LLM gateway, model registry, context management](06-llm-and-context.md) | 05 |
| 07 | [Memory and knowledge](07-memory-and-knowledge.md) | 13 |
| 08 | [Surfaces: HTTP, WebSocket, channels, CLI/TUI](08-surfaces.md) | 10, 11 |
| 09 | [Security and identity](09-security.md) | 12 |
| 10 | [Persistence, blobs, jobs](10-persistence.md) | 09 |
| 11 | [MCP, A2A, P2P](11-network.md) | 14 |
| 12 | [Triggers, scheduler, heartbeat, notifications](12-triggers-and-notifications.md) | 15 |
| 13 | [Deployment, distribution, operations](13-deployment-and-operations.md) | 01 |
| 15 | [Threat model per profile (OWASP Agentic Top 10)](15-threat-model.md) | 12, 17 §4.1 |
| 16 | [Service targets and alerts](16-service-targets.md) | 17 §4.5 |
| 17 | [Trying an agent on test cases](17-evals.md) | 17 ISS-046 |

## The design in one paragraph

A single Node process hosts a **plugin kernel** (everything with a second plausible
implementation is a plugin). **Configuration** is a layered stack — schema defaults →
profiles → agent packs → instance file → env → runtime overlay — where every key declares its
impact and who may change it, and `locks` turn the dial from fully live to fully pre-defined.
**AgentSpec** (what the agent is) and **Profile/Role** (who may reach it and what they may do)
together span domain agents to personal agents. Every surface goes through one **Ingress** that
attaches a **Principal**; every session input is a command in a durable **actor inbox**; turns
run an **own ReAct loop** over an own **LlmGateway** (Vercel AI SDK underneath); all tools pass
one **execution pipeline** (permission, approval, audit); async outcomes use one persisted
**suspend/resume** primitive; one versioned **event** contract is sequenced, persisted and
replayable. Storage is one SQLite database by default (Postgres optional), with sqlite-vec for
vectors. The same artifact runs as `npx agento` on a laptop or as a slim/full Docker image.
