# ADR 0043 — Errands, notes and facts

Date: 2026-12-29 · Status: accepted

## Context

Asked to send a message when a background command ends, a model saved that as a lasting fact. It was offered in every later
conversation, although it was over within the hour. `memory_save` was the only place that promised to keep something, and task
ids counted from 1 after each start, so the fact could later match another task.

Other self-hosted agents (OpenClaw, Hermes Agent) send the end of a background command back into its conversation, as we do.
They keep "when X, do Y" apart from memory, or tell the model what not to save.

## Decisions

1. **An errand belongs to what it waits for.** `run_command` and `monitor_command` take `when_done`; `when_command_done` sets it
   on a running task. The end of the task carries it, once. It lives with the task in the process: neither survives a restart.
2. **Three places, chosen each time.** `memory_save` requires `keep`: `always` (a fact) or `this_conversation` (a note). It has no
   default, because the default is what a weak model gets wrong. Notes are records of kind `note` in the memory collection, so
   ownership, trust, erasure and both databases work as for facts. No migration.
3. **Notes go along with every input, engine events included.** That is what makes them survive compaction. At most 20 per
   conversation. `memory_search` does not return them.
4. **The engine refuses only what it can know.** A text that names a task of this conversation is not saved, and the answer
   names the right tool. Guessing errands from words was rejected: it fails in other languages, and refuses real facts.
5. **Task ids are random** (`bg_k3f9`).
6. **`memory.facts.ask_first`** uses the approval flow. With it, facts are not extracted from summaries: nobody could be asked.
7. **An incident conversation does not repeat the alert it was opened from.** Same words, same conversation: refused. Different
   words are news.

## Not built

- `when_done` for sub-agents: their result returns to the very turn that started them.
- `when_done` for schedules: the task text already says what to do.
- An expiry for errands: they end with the task.
- Telling a conversation that a restart ended its background commands.
- A page in the web app that lists facts and notes.
