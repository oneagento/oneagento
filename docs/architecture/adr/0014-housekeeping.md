# ADR 0014 — Housekeeping: retention and erasure (P5-07)

Date: 2026-12-10 · Status: **Accepted** (within the freedom granted in ADR 0001; D-RETENTION)

## Decisions

1. **One service, features plug in.** `Housekeeping` (engine) owns conversations, events, the
   inbox, jobs, files and conversation logs; every feature that keeps per-user or per-conversation
   data registers a `Housekeeper` (`HOUSEKEEPERS`, in the store package so lower layers can use
   it) with `eraseUser`, `eraseSession` and/or `sweep`. Memory, schedules, alerts and heartbeat
   notes do so now; a plugin that stores user data registers its own and erasure reaches it.
2. **Retention** (`retention.*`, live; D-RETENTION) runs 5 s after start and every
   `sweep_interval_minutes` (60):
   - conversations not used for `conversation_days` (default 0 = kept), of the kinds in
     `conversation_kinds` (chat, trigger, incident by default; the heartbeat archive has
     `heartbeat.archive_days`), erased whole, sub-agents included;
   - conversations with no message after `empty_conversation_minutes` (60, not in use) — Python's
     ENG-110 sweep used 5 minutes, which could remove a conversation someone had just opened;
   - events beyond the newest 5,000 per conversation or older than 30 days (events are for live
     replay; messages are the history);
   - handled inbox entries after 7 days, finished jobs after 7, alerts after 90, finished or
     cancelled schedules after 90 (each 0 = kept where it applies).
   Files keep `media.retention_days` and log files `logging.file.retention_days`.
3. **Per profile**: `public_chatbot` keeps conversations and files 30 days, `sandbox` 7;
   `personal`, `server_bot` and `team_node` keep them until deleted.
4. **Erasing a conversation** (every delete route) stops it and removes its sub-agent
   conversations, its files, its log file and what features keep for it, then the rows (messages,
   events, inbox, tool calls, turns go with them) — fixes spec 09 D4, where a deleted session
   left events, files, logs and memory behind. Memory removes the conversation's summaries; facts
   learned in it stay, because they are the user's (listed and forgotten on their own).
5. **Erasing a user** (`DELETE /api/v2/users/{id}/data`, `auth:manage`; `DELETE /api/v2/me/data`
   for one's own data, the public chatbot's "forget me") removes all their conversations, files,
   memory, schedules, alerts and heartbeat notes. Both need `?confirm=yes` and are recorded in the
   security log. The account, its API keys and paired devices stay (data, not access), and the
   security log keeps its entries.
6. **`agento` CLI commands** for erasure are not added: the API covers them and the server must be
   running to stop live conversations cleanly.
