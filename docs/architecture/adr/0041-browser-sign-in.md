# ADR 0041 — Browsers sign in with a one-time code

Date: 2026-12-28 · Status: **Accepted**

## Why

The web app asked for the admin token. A browser then kept the one credential that opens everything and that cannot be taken
back from a single browser. Device pairing already gave phones a token of their own; nothing used it for browsers, and a code
could only be made with the admin token at hand.

## Decisions

1. **`agento pair` makes a code** in the instance's own database, so it works in a container and with any storage. Whoever can
   run it can read the admin token anyway. Without `--admin` the device may only chat.
2. **It turns pairing on when it is off**, and says so. When devices paired earlier could then sign in again, it lists them and
   stops, unless `--force` is given: pairing may have been turned off because of a lost phone.
3. **The link carries the code after `#`,** which no server receives. The app takes it out of the address and waits for a click:
   a browser that loads pages ahead of time must not use the code up.
4. **A link never names the agent.** On a hosted page the person enters the address, so a link cannot lead somebody to a
   stranger's agent.
5. **A device can sign itself out** (`DELETE /api/v2/devices/current`), whatever its role. Forgetting the token only in the
   browser would leave it working.
6. **`device_token` before `local` in the `personal` profile.** A device on the same computer has the access it was given.
   With `local` first it had the owner's, and revoking it changed nothing.

## Consequences

- With the `personal` profile, the page the agent serves on its own computer needs no sign-in: `local` accepts it. A hosted
  page always needs a code, because its origin is another one.
- An instance with its own `auth.authenticators` keeps its order. `agento pair` says so when the list has no `device_token`.
- The admin token still works in the app, under "Use a token instead".
