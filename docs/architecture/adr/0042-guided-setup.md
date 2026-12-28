# ADR 0042 — Guided setup

Date: 2026-12-29 · Status: accepted

## Context

A new user had to run `init`, `secrets set`, and write nine lines of YAML before the first answer. `agento chat` without a
model opened a prompt and refused every message. Other self-hosted agents (Hermes Agent among them) lead through this with
questions, so people expect it.

## Decisions

1. **`agento setup` writes `agento.yaml`, not the runtime layer.** The file stays the one place where a person sees how the
   agent is configured. Only the sections that change are rewritten (`config-file.ts`); all other lines stay byte for byte.
2. **A model has to answer before anything is saved.** The try goes through the real gateway with a tool on offer, because a
   model that cannot use tools passes a plain greeting and fails later. "Use it anyway" exists for a provider that is down.
3. **Models are never replaced.** A new choice gets its own entry and `positions.agent` points to it. A second address of the
   same kind gets its own provider entry.
4. **Only offered where somebody can answer.** Without a terminal it ends with the manual way. It has no flags for answers:
   scripts write the file.
5. **The agent lives in the user folder** unless there is one already or `--here` is given, so that `agento chat` works from
   every folder. `init` still makes `./.agento`.
6. **Telegram: the chat that sends the code on the screen is let in.** Knowing the name of the bot is not enough. Only private
   chats count, 20 wrong codes or 3 minutes end it, and a bot that has a webhook elsewhere is taken over only after a yes.
7. **The key is typed at a prompt that does not show it** and goes to the secret store. It is never an argument.

## Not built

Pairing further people from the chat itself, a service that starts with the computer, and a choice of character.
