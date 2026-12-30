# ADR 0045 — Signing in: refused, cannot tell, and a user service of the company

Date: 2026-12-30 · Status: accepted

## Context

Companies have users already. `jwt` covers those with signed tokens; everybody else needed a plugin. Two weaknesses of the list of
sign-ins showed as well:

- A type that failed was skipped, so a user service that was down looked like a wrong token (401), and pages threw good tokens away.
- A wrong or expired credential fell through to `local`. On the computer of the agent, its holder became the owner.

## Decisions

1. **A type of the list has four answers:** an identity, nothing to look at, refused, cannot tell. The last two are new. They are recognised by
   a field and by an error code, not by class, so a plugin needs no package of ours and may have another copy of it.
2. **"Cannot tell" is 503** (`sign_in_unavailable`, with `Retry-After`), and WebSockets close with 1013. It counts only when no other type
   knows the caller. Any failure of a type counts as "cannot tell" when a credential was presented. Open connections are kept while
   nobody can tell. An identity provider whose keys cannot be fetched counts as well.
3. **`local` is asked last and only about callers without a credential**, wherever it stands in the list. The web app drops a token that is refused
   and tries once without it.
4. **`ask_url`** asks an address who a token belongs to: with the token itself, or by OAuth token introspection (RFC 7662). Good answers are kept
   60 seconds by a hash of token and settings, refusals 10 seconds. Wrong tokens are limited per address.
5. **Our own credentials never go there.** They are recognised by their prefix and by comparison with the admin token. Cookies cannot be
   chosen as the header, because of requests from other websites.
6. **Public routes no longer look at credentials**, unless their handler asks (`identify()`). What arrives there may be meant for the route
   alone, for example the token of another agent.
7. **A new kind of caller, `login`:** a person known by a sign-in outside. Untrusted by default, like `jwt`.
8. **`auth.mode: basic`** joins the block of ADR 0044, since introspection addresses usually expect it.

## Consequences

- A program that sent a wrong token from the computer of the agent used to work, as the owner. It now gets 401.
- `caller` is gone from the context of routes; plugins with public routes use `await identify()`.
- For up to a minute (`cache_seconds`), somebody who signed out in the company's system is still known here.

## Not built

- Keeping people signed in from memory while the service is down for longer than the cache.
- Checking `auth` of a user service when the agent starts: it would need a token of a real user.
