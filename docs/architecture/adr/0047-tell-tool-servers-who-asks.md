# ADR 0047 — Telling a tool server who is asking

Date: 2026-12-30 · Status: accepted

## Context

An order system behind MCP has to know whose orders to show. Passing a customer number through the model is no way: a customer can talk it into
another one. Companies also have servers that want a token of their own and follow no standard.

## Decisions

1. **`auth.mode: identity`**: each request carries a token that the agent signs (ES256, 5 minutes, `aud` = the server). `sub` is the person the turn
   runs for: who asked, not who owns the conversation or allowed the call. `kind` says how they are known, `act` names the agent. More about the
   person goes along only when `claims` lists it.
2. **`auth.mode: forward`**: a token that the page sends with a message goes to the one server that names its header, as it came.
3. **Forwarded tokens go past the message, not in it** (`PageSecrets`). Messages are stored before they are worked on, so the token waits in memory
   under the id of the message, is taken once by its turn, and is gone when the turn ends. Nothing about it is in the database, in events, in logs or
   in what the model sees; it is also taken out of an answer that repeats it.
4. **Nobody lends a token.** One that comes with an approval counts only if the person who approves is the one the call is for.
5. **Credentials of the agent itself are never forwarded,** whatever header the settings name.
6. **A connection per person and conversation** for both modes, opened at the first call, closed after 5 minutes without use, at most 200. What a
   server remembers about a connection then concerns one person. The key of a connection holds what is claimed about the person, or a hash
   of the token.
7. **The shared connection stays** for what concerns nobody: the list of tools, notices about it, and pings. There the agent speaks as itself
   (`kind: agent`), or with `list_token`.
8. **`auth.mode: oauth_client`** uses the block of ADR 0044, for servers that know the agent only.
9. Tokens go over https only, to the origin in the settings only, and redirects are not followed.
10. A server that answers 400 or 404 to a connection it knew has forgotten it, and has not run the call: it is made once more on a new one.

## Consequences

- The first call of a person in a conversation takes one or two requests more.
- With several servers a forwarded token is only on the one that took the message, so conversations need sticky sessions there.
- After a wait (an approval, a sub-agent) a forwarded token is gone; an approval can bring it again.

## Not built

- Forwarded tokens for sub-agents and for the older API (`/engine/ws`, `/engine/send`), and for `/mcp` and A2A callers.
- Lists of tools that differ from person to person. The agent sees one list per server.
- Keys of the person themselves, such as their own calendar: the next step.
