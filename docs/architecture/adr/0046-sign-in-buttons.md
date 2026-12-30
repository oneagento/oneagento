# ADR 0046 — "Sign in with …": the agent does the sign-in

Date: 2026-12-30 · Status: accepted

## Context

Websites without users of their own, and the web app, want a button "Sign in with Google", GitHub or the login server of a company. The
page is often on another address than the agent, and several servers may run side by side.

## Decisions

1. **An interface with two kinds built in.** `auth.providers.<name>.kind` is `oidc` (`openid-client`) or `github`; plugins add more
   (`auth-provider`). Google, Microsoft and others are settings, not code.
2. **The provider only says who it is.** Its tokens are dropped at once. The agent gives out its own: a login token (`lt_`, 15 minutes, signed,
   checked without the database) and a renewal token (`lr_`, good once).
3. **A small record per sign-in** (`sign_ins`), because a signed token alone cannot be taken back. Signing out ends it; the server that heard it
   refuses the login token at once, others when it ends. An open connection is checked against the record, so it outlives its token and closes
   after a sign-out.
4. **Renewal is by number.** The renewal token before the current one works for 60 seconds more and gives the same answer, for two tabs and for
   answers that got lost. Later use of an old one ends the sign-in. After `stay_signed_in_days` (30) the provider is asked again.
5. **The page gets a code, not a token,** after the `#` of its address: good once, for a minute, and only with the secret that the page made at the
   start. A code that is stolen, or put into a link for somebody else, is worth nothing.
6. **Pages to return to are listed** (`auth.login.return_to`), compared by origin. The callback uses `server.public_url`, or this computer; the
   `Host` header never decides it. Each provider has a callback of its own, so that one cannot answer for another.
7. **`who` must be written.** An entry without it lets nobody in. It is asked at every request, so a change counts at once. A role that
   `anyone` can get must be limited to one agent, as for website visitors.
8. **Only checked email addresses count,** and at Google the domain is what `hd` says, not the end of the address. The user's id is made
   of the provider's own id for the person, never of the address.
9. **State that lives for minutes** (a sign-in under way, a code) is in `one_time`: encrypted, found by a hash of its secret, deleted as it is read. So
   the callback may arrive at another server.

## Consequences

- Tokens are kept in the storage of the page, not in cookies: the page may be on another address, and requests of other websites carry
  nothing. A page that runs foreign scripts can lose them, like any token it holds.
- With several servers a login token can live up to 15 minutes after a sign-out on another server.

## Not built

- One user for a person who signs in with two providers.
- Providers that answer with a form (`response_mode=form_post`, Apple), and membership of GitHub organisations in `who`.
- A command for the list of sign-ins; the API has it.
