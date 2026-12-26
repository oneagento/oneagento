# ADR 0012 — Sub-agents (P5-05)

Date: 2026-12-03 · Status: **Accepted** (within the freedom granted in ADR 0001)

## Decisions

1. **One primitive: the child conversation** (architecture 04 §8, spec 04 Q-07). Both
   `spawn_agent` (one task, a report) and `assign_agent` (a named worker that keeps its history
   between jobs) create a stored conversation of kind `subagent` with `parentId` set, owned by the
   parent's user. Python's ephemeral sub-agent had no history, events or token accounting (D-08)
   and its workers lived only in memory (D-11); here both are ordinary conversations: their
   transcripts are kept (deleted with the parent), their events are recorded, and their tokens
   count toward the user's daily allowance.
2. **The parent waits as a pending call.** The tool returns a `child` pending result and the
   parent's turn suspends; when the child's turn ends, a listener resumes the parent's call with
   the report (or the failure, or the worker's question). Both sides are stored, so a restart in
   the middle loses nothing. HTTP `wait` (`Engine.ask`) keeps waiting while a turn is suspended only
   on sub-agents, so a caller gets the final answer.
3. **Containment** (RT-900): a child's tools are names taken from the parent's permitted set of
   that moment (`ToolContext.tools`); asking for a name the parent lacks fails the call. Never
   granted: tools that widen a session (`load_tools`, `toggle_tool`, …, `escalate`); tools that ask
   a person first only with `allow_approvals`; the delegation tools only when another level is
   allowed (`subAgents.maxDepth`, default 1). The grant is stored as the child's tool selector, so
   the engine's ordinary tool view enforces it; a worker's grant is re-checked against the
   parent's current tools on every job.
4. **Who may delegate is per agent**: `subAgents.allowed` (default false), `maxConcurrent`
   (children working at once) and `specs` (which agents a child may run as; default the parent's
   agent). Python's global `sub_agents.enabled` is replaced by this; `sub_agents.*` keeps the
   instance-wide defaults (`default_timeout_s` 300, `max_report_chars` 8000,
   `max_rounds_per_job` 3).
5. **Workers ask through a suspended call**: `ask_parent` (only in `subagent` conversations, and
   only granted to workers) suspends the worker with the question; the parent sees "Worker 'x' is
   asking: …" as its call's result and answers with `answer_agent`, which resumes the worker's
   call and waits for its next result. More than `max_rounds_per_job` answers in one job are
   refused.
6. **Time limits** cancel a child's turn (`timeout_s`, default `sub_agents.default_timeout_s`);
   the parent gets "timed out". The timers are in memory: after a restart a child that is still
   running finishes without a limit.
7. **Not built**: a per-call `max_steps` (the child's agent budget applies; Python accepted and
   ignored it, D-10).

   **Child tokens (P8-04, spec 04 D-08):** what a child spends on a job (its turns' reported
   usage, a worker's question rounds included) travels with its report: on `subagent.finished`
   (`usage`) and on the parent's `tool_resume` command, whose tokens count against the parent's
   next turn's `maxTokensPerTurn`. A conversation's `engine.max_tokens_per_session` counts its
   sub-agent conversations, any depth. The daily allowance already counted them (same owner).
   The per-job tally is stored with the parent's waiting `child` call (`PendingCalls.addUsage`,
   #86): a job cut off by a restart still reports what it spent before. One child's turn endings
   are handled in order, so the tally is complete before the report goes out.
