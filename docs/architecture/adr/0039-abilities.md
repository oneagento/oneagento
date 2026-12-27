# ADR 0039 — The agent knows its own abilities

Date: 2026-12-28 · Status: **Accepted**

## Why

Asked "can I write to you on Telegram?" or "will you still know this next week?", the agent guessed. It
saw only the tools of the conversation, so it denied what was merely switched off, and was wrong
about its own memory. Text in the prompt that lists features goes stale; the parts know the truth.

## Decisions

1. **Every part describes itself.** `ABILITIES` is a registry like any other: title, what it does,
   its state for this person and agent, and the owner's steps to turn it on. Plugins use it too. A
   part whose state cannot be read is reported as unknown, never as an error of the whole answer.
2. **`about_myself` is a read-only tool without arguments.** It lists what is on, what is off with
   the steps, and what is broken with the repair from diagnostics. It never contains secret values.
3. **Some facts are told in every turn.** Small models do not look things up about themselves. So
   the prompt says how the memory works and names what is switched off; the steps stay in the tool.
   Parts that only matter for running the agent (`technical`) are left out there. This happens in
   conversations with a person, not in scheduled runs.
4. **Only for those who may see diagnostics** (`diagnostics:read`), and not in turns of untrusted
   text. A visitor of a public chatbot learns nothing about the setup, from the tool or the prompt.

## Consequences

- The prompt grows by up to about 1,500 characters for the owner. It changes only when the setup
  does, so prompt caching keeps working.
- A small model can still answer wrongly. The facts are in front of it; the engine does not check
  its answer.
- A test checks that the steps name only settings that exist.
