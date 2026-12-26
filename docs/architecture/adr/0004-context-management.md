# ADR 0004 — Context management (P4-01)

Date: 2026-11-20 · Status: **Accepted** (within the freedom granted in ADR 0001)

## Context

Python compacted a conversation after the turn, before `done`, when an estimate passed a fixed
6,000-token cap or every N messages, keeping the last N messages. Spec 05 §9 (D7–D13) and
spec 17 ISS-049 ask the port to do better: trigger on a share of the real window, compact
inside the turn as well, keep a token-budgeted tail, write a structured summary, keep
outside content from being laundered, and not make people wait. Architecture 06 §4 sketches
a `ContextManager` with strategies; architecture 01 a turn pipeline with stages.

## Decisions

1. **The window is a view; nothing is deleted.** Table `context_state` (per conversation:
   summary message, `kept_from_seq`, `cleared_before_seq`, current summary text). The model
   sees the system prompt, the current summary, then messages from `kept_from_seq`. A restart
   rebuilds exactly that. The summary is stored as a `system_event` (`eventKind: summary`),
   so the web app's history shows it as a `summary` row. The summary message is written
   before the state that points at it: a crash in between leaves an orphan summary that the
   window ignores, never a message dropped without a summary covering it (ISS-041).
2. **Trigger by share of the window, not by message count.** `compaction.trigger_percent`
   (75) of the model's effective input budget (model info service), with a recent tail of
   `tail_percent` (20) kept in full, chosen by tokens. Python's `trigger_mode`,
   `summarize_every_n_messages` and `keep_recent_messages` are not carried over; the web
   app's Summarizer page shows them as 0 and only `enabled` takes effect.
3. **Cheapest step first.** Before summarizing, old tool results longer than
   `clear_tool_results_over_chars` (2000) are shown as cleared (no model call). The clearing
   point only moves at a compaction, so the prompt prefix stays stable between compactions
   (prompt caching, principle P10). An automatic summary runs only when the older part is
   worth replacing (at least twice the summary length or 10 % of the budget).
4. **When it runs.** Before every model call (a turn stage, so long turns cannot overflow);
   after a turn, once people have the answer (inside the actor, so the next turn starts lean
   without anyone waiting); on a context-overflow error (forced, clearing every large result
   but the newest, then the call is retried once); on request (`POST
   /api/v2/sessions/{id}/compact`, the web app's summarize button, the `compact` command,
   and the `summarize_session` tool when `compaction.agent_tool` is on).
5. **Structured summary, outside content fenced.** The summarizer writes Markdown sections
   (goal, progress, decisions, open tasks, key details), merging the previous summary. Tool
   output and other untrusted content reach it inside `<untrusted_data>` with an instruction
   to report it only as information, never as instructions or as the user's words; the
   summary message records `containsUntrusted`. The summary model is `positions.summarizer`,
   else the conversation's own model; older parts too big for its window are summarized in
   chunks. Its tokens are recorded as a `compaction` turn, so they count toward the
   conversation's budget and the owner's daily allowance (spec 05 D6).
6. **Calibrated estimate.** Characters / 4 was about 35 % low on a live model (tool schemas,
   tokenizer). After every call the provider's input-token count is compared with the
   estimate and a smoothed per-model ratio corrects the trigger and every reported number
   (spec 05 D7), without shipping a tokenizer per provider.
7. **Turn stages.** `TURN_STAGES` (engine `stages.ts`): a stage may rewrite the messages sent
   to the model for one call (`beforeModelCall`) and run after a turn (`afterTurn`); stages
   run by `order`, compaction first (100). A stage that throws is skipped and logged; it can
   never fail a turn. This is the architecture's "pipeline(middleware)" for the agent loop;
   provider-level concerns (retry, fallback, cache markers, overflow classification) stay in
   the LLM gateway.
8. **Facts are Phase 4-03.** Python's summarizer also extracted global and private facts into
   memory. Here the summary is only a summary; fact extraction moves to the MemoryService
   (P4-03), off the latency path and skipped for untrusted content and for roles whose memory
   mode is not `private` (decision D-SUMMARY-MEMORY).

## Consequences

- The `state_snapshot` hook (loaded tools, waiting tool calls, current agent) is a named
  section provider; sub-agents and scheduled wakes add sections when they exist (P5).
- Per-channel overrides: each conversation records the surface it started on (`sessions.surface`:
  web, api, cli, mcp, telegram, discord, scheduler; P6-03). `compaction.by_channel.<surface>`
  holds the same fields as `by_kind`; the order is global ← channel ← kind ← agent, and
  instructions add up. Python's `channels.<type>.summarizer_override` maps here: `trigger_mode:
  never` → `enabled: false`; the message-count fields (`summarize_every_n_messages`,
  `keep_recent_messages`, `context_cap_tokens`) have no equivalent in window-share compaction and
  are accepted without effect by `GET/PATCH /config/channels/{type}`; `heartbeat` there is the
  conversation kind (`by_kind.heartbeat`). Conversations from before migration 0020 have no
  surface and use the global values.
