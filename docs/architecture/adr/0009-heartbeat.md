# ADR 0009 — Heartbeat (P5-02)

Date: 2026-12-02 · Status: **Accepted** (within the freedom granted in ADR 0001)

## Decisions

1. **Safe defaults** (fixes D-9): `heartbeat.enabled: false`, `tool_scope: restricted`,
   `interval_seconds: 1800`. Turning it on is one switch in the web app or config.
2. **Cadence survives restarts.** The time of the last check-in is stored (`heartbeat_state`,
   migration 0017) and the next one is on its grid (NTF-074). The first check-in ever runs at
   once (NTF-073); after that a restart does not cause one, which removes Python's
   "every boot fires" cost and crash-loop amplification. After downtime the latest missed slot
   runs once. Quiet hours skip a slot and the grid continues; they are read in
   `heartbeat.timezone` (IANA, default UTC; D-25).
3. **Its own loop, not a scheduler job.** The heartbeat is one per instance and must not appear
   among the user's scheduled jobs; a small timer loop re-reads its settings on every pass and is
   poked on `heartbeat` config changes (NTF-071/072). One check-in at a time; a pass that fails is
   logged and the loop goes on (NTF-076). "Check now" (`POST /api/v2/heartbeat/run`) runs one
   even while the heartbeat is off.
4. **Each check-in is a fresh conversation** of kind `heartbeat`, run by the built-in agent
   `heartbeat` as a `trigger_fire` turn (an engine event, never a user message), so check-ins do
   not pile up context; continuity is the state scratchpad (`update_heartbeat_state`, NTF-081).
   Afterwards its messages are copied into the closed conversation `heartbeat-history` (what the
   web app's *Full transcript* opens) and the check-in's conversation is removed (NTF-079).
   The archive keeps `archive_days` (default 14; 0 = all), which fixes D-26.
   A check-in's tokens go into the daily usage ledger when its turn ends, credited to the user it
   ran as (`heartbeat.user_id` at that time; #86). Removing its conversation does not take them
   back, and they never go to the owner of `heartbeat-history`.
5. **A deadline per check-in** (`timeout_seconds`, default 600; fixes D-6): past it the turn is
   cancelled, the check-in is recorded as `timeout`, and the loop continues.
6. **The `heartbeat` agent is built from settings on every lookup** (`AgentCatalog.define`, a new
   extension point): the default agent's instruction and memory, the model `heartbeat.model_id`,
   else `positions.heartbeat`, else the default agent's model; `max_steps` and the timeout as its
   budget. `restricted` = tools that only read, up to mid impact; `full` = the default agent's
   tools. Its own tools are always allowed (`ToolSelector.always`, a new selector field;
   `exclude` still wins). An `agents.catalog` entry with id `heartbeat` replaces it entirely.
   Unlike Python, read-only MCP tools are not cut off in `restricted`: the rule is the tool's
   declared effect, not where it comes from.
7. **Notes** (fixes D-7, D-8): a note is marked read only when the check-in that saw it finished;
   it carries who left it and their trust. Notes from trusted people are instructions; others are
   given as data (`data` parts) and make the check-in untrusted. A caller-supplied `user_id` is
   ignored. Leaving a note needs `scheduler:write` (Python: `notifications`, held by devices).
8. **Runs as** `run_as_role` (default `operator`) for `user_id` (default
   `identity.default_user_id`), with the role's current rights, trust lowered by notes as above.
9. **Not built here:** `notify_user` and alerts arrive with the notifier (P5-03; the name is
   already in the heartbeat's always-allowed tools); `heartbeat.summarizer_override` (check-ins
   are short and fresh each time); `/heartbeat <note>` in chat channels arrives with the channels
   (Phase 6). `notify_channel` is accepted and ignored.

## Addendum — Phase 5 sweep (2026-12-10)

10. **A check-in a restart cut off is archived, not repeated.** A check-in's id now names its
    slot (`hb_<slot>`). On start, the heartbeat finds check-in conversations a crash left behind,
    lets one the engine resumed finish (up to `timeout_seconds`), archives it into
    `heartbeat-history` with the engine's recovery note, and records that slot as `error:
    interrupted by a restart`. That slot is not run again; the next is. Notes it saw stay unread,
    so the next check-in sees them. This matches scheduled runs: work cut off by a crash is
    reported, never silently repeated. Before, the conversation was left behind and the slot ran
    a second time.

## Addendum — website checks and waiting (2026-12-27)

11. **`restricted` includes `http_check`.** It needs the network mode, so the rule "tools that only read" left it out, and the
    documented example could not work. It changes nothing, returns no page content, and asks first unless the site is in
    `egress.auto_approve`. The default agent's `tools.exclude` applies to restricted check-ins too.
12. **A check-in waits for what it asked for.** A turn that asks for approval or starts a sub-agent ends as suspended. The
    check-in took that for finished, recorded `ok` and removed the conversation, and with it the question. Now it waits, up to
    `timeout_seconds`, and a timeout says what it was waiting for.
13. **A stop does not wait for a check-in.** The check-in is left as it is, without writing to a database that is about to
    close; the next start archives and records it (10).
