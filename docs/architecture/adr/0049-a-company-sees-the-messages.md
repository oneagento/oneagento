# ADR 0049 — A company's own system sees the messages

Date: 2026-12-30 · Status: accepted

## Context

Companies want their rules applied to what people and the agent write (personal data, promises), and a record in their own system. Reading our
database is no interface, and a plugin is too much to ask of somebody who has a web service already.

## Decisions

1. **Three moments, one setting (`message_hooks`)**: `before_store` and `before_answer` wait for an answer (`allow`, `replace`, `refuse`), `after_store`
   sends a copy. The setting is the first user of a registry (`MESSAGE_HOOKS`) that plugins fill the same way.
2. **It lives in the engine**, not in a feature of its own: a check must not be missing because something else failed to start.
3. **`before_store` is asked at the one entrance, before a conversation is made.** The title comes from the checked message. Entrances that made the
   conversation first (the older web page, MCP, chat channels) no longer pass a title or make one. Of a refused message stays that it was refused, by which
   hook, and its id. Its files are deleted, unless an earlier message has them. The A2A library stores tasks before we see them, so callers'
   words are left out of its records while a check is on. A note given with "deny" is checked like a message.
4. **`before_answer` holds everything back**, also reasoning, until the whole answer is checked, and also what was written when somebody presses stop.
   Refused words beside a tool call are left out and the tools run; a refused answer becomes a text of the operator.
5. **`on_error` has no default.** Refusing stops the chat, allowing lets messages pass unchecked; only the operator knows which is worse. Hooks of
   plugins refuse unless they say otherwise.
6. **A mistake in the setting refuses every message.** The settings leave out a wrong entry and go on, which is right elsewhere and here would mean
   that nothing is checked while everybody believes so.
7. **Checks run side by side, messages stay in order:** a message waits for the earlier ones of its conversation only.
8. **Copies are jobs, queued in the transaction that stores the message.** The job holds ids, the text is read when it is sent. Tried 11 times in
   about a day, each hook in a line of its own. The id stays the same, a number gives the order.
9. **Erasing is passed on**, with the reason, because a company that keeps records on purpose may follow a request and not our retention.
10. Calls go through `Outbound`: https, no redirects, small answers, signed. The agent cannot change the setting, not even with an approval.

## Consequences

- Each check adds its time to every message. Answers appear at once instead of word by word.
- `before_answer` does not keep a text from the AI provider, which wrote it.

## Not built

- Checks of tool arguments, of content of files and voice messages, and of tasks from schedules and webhooks.
- Copies of old messages.
