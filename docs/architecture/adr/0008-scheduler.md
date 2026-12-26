# ADR 0008 — Scheduler (P5-01)

Date: 2026-12-02 · Status: **Accepted** (within the freedom granted in ADR 0001)

## Decisions

1. **One table, in the instance database** (`schedules`, migration 0016), not Python's separate
   `scheduler.db` (D-21). A schedule is one row for its whole life: a repeating one moves its
   `next_fire_at`, it does not make a new row per occurrence. Rows are history: done and
   cancelled ones stay.
2. **At-least-once delivery, never doubled** (D-DELIVERY; fixes D-16, D-17). A poll claims each
   due occurrence with a compare-and-set on `(id, status, next_fire_at)`, so two pollers never
   both win it, then enqueues a job keyed `sched:<id>:<fireAt>`. A dispatcher leases the job and
   puts a `trigger_fire` command into the target conversation's inbox under the same key. A crash
   at any step is retried by the job queue (backing off 5 s, 10 s, … up to 5 min; after
   `scheduler.max_attempts` the problem shows in diagnostics); the inbox key makes a repeat
   harmless. A run into a *new* conversation opens it with an id made from the occurrence, so a
   retried delivery finds that conversation instead of opening a second one (the inbox key is per
   conversation).
3. **Where a run goes** (architecture 12 §2, spec 15 D-18): `origin_session` — the conversation
   it was made in, loaded again if it is not in memory, a new one if it was closed or deleted;
   `new_session` — a new conversation each run; `named_session` — one conversation per name
   (configured schedules use `config:<id>`). The run is an engine event (`system_event`, kind
   `trigger`), never a user message.
4. **A run acts as its maker, never with more** (D-19). The schedule stores who made it (user,
   role, memory mode, trust of the turn it was made in). At fire time the role's current policy is
   applied (`auth.system`) and trust and memory are the lower of then and now, so a schedule made
   while working on outside content runs untrusted, and a role cut down later runs cut down.
   Everything is owned by its user: other users' schedules are "not found", `mark_task_done`
   included (Python's was not session-scoped).
5. **Rules** keep Python's `interval:N`, `daily:HH:MM`, `weekly:D:HH:MM` (D 0 = Monday) and add
   `cron:<expression>` (croner), read in an IANA timezone per schedule (default
   `scheduler.timezone`, UTC; D-TZ, D-25). Intervals stay on the grid of their first fire time.
6. **Missed runs**: `catch_up: latest` (default) runs a missed occurrence once and continues on
   the grid; `none` skips missed occurrences of a repeating schedule (late by more than two polls
   or a minute). A missed one-time task always runs (spec 15 NTF-119). Architecture 12's `all`
   (replay every missed occurrence) is not built: no use found, and it can flood a conversation.
7. **Overlap policy is not built**: a run is a turn in a conversation, and a conversation runs one
   turn at a time, so a second run waits in the inbox (`queue`). `skip`/`parallel` can come with a
   caller that needs them.
8. **Surfaces share one validation** (NTF-092): agent tools (`schedule_task`,
   `list_scheduled_tasks`, `cancel_scheduled_task`, `edit_scheduled_task`, `mark_task_done`; on
   while `scheduler.enabled`), `/api/v2/schedules*` (own schedules; everyone's with
   `sessions:all`; scopes `scheduler:read` / `scheduler:write`), and v1 `/engine/scheduler/jobs*`
   with Python's answers for the web app's Automations page (v1 rules are UTC). Every change is a
   security event `scheduler.<action>` (NTF-136). `mark_task_done` finishes a one-time task
   (`done`, no next run) whether or not it has fired yet, and says so (#88); a repeating one
   records when and keeps its next runs.
9. **`schedules:` in config** are seeded by id at start and on change: new ones created, changed
   ones updated, removed or disabled ones cancelled. They must repeat, and run as
   `run_as_role` (default `operator`) for `user_id` (default `identity.default_user_id`).
10. **Agent choice**: a schedule keeps the conversation's agent only for a caller allowed to choose
    agents (`agents:choose`); otherwise a new conversation gets the caller's default (or pinned)
    agent, as any conversation they open would.

## Addendum — Phase 5 sweep (2026-12-10)

11. **Claim and queue are one transaction** (`SchedulesRepo.fire`). Claiming an occurrence and
    queueing its run used to be two writes, so a crash between them lost that run: the schedule
    had moved on and no job existed. The G5 soak test reproduces this against the old code (it
    lost 4 runs in 72 simulated hours) and passes with the fix.
12. **A new poll interval applies at once**: a `scheduler` config change wakes the poller
    (`Scheduler.poke`) instead of waiting out the old interval (TST-1134). The wait is never
    under a second (TST-1135).
13. **`list_scheduled_tasks` points at hidden paused tasks**: with `status_filter` `pending` or
    `fired`, it says how many paused tasks were left out and how to see them (TST-1128).
14. **A caught-up run says it is late** (#43): when an occurrence is claimed more than two polls
    (at least a minute) after it was due, the job records when, and how many later occurrences
    were folded into it. The run's message then says "This run is N late … N later runs were
    missed too and are folded into this one: do it once, for now." Found by the real soak, when
    a laptop slept for three hours.
