# ADR 0044 — Calling other systems: who is asking

Date: 2026-12-30 · Status: accepted

## Context

Companies want the agent to call systems of theirs: a receiver for alerts, a check of messages, a user service, tool servers. Each
of them has to know that the call comes from this agent, and for tool servers also for whom. Until now every such place had its own way:
static headers, or an HMAC header of our own.

## Decisions

1. **One `auth` block** (`OutboundAuth`) for every address the operator writes into the settings, and one class that uses it
   (`Outbound`, `@oneagento/auth`). The first user is the alert webhook.
2. **`signature` is Standard Webhooks.** It has libraries in most languages, signs id and time along with the text, and allows two secrets
   while one is replaced. Only secrets in the form of the standard are taken: its libraries decode base64 whatever they get, so a plain
   word would give the other side other bytes, and the error would only show there.
3. **`identity` is a JWT the agent signs itself**, for receivers that should hold no secret. ES256, because every common library checks it
   and some do not know Ed25519. Valid five minutes, made for one receiver (`aud`).
4. **The signing key is one of its own.** The keys of the agent identity and of A2A say other things. It is kept in the encrypted credential
   store, not in a file, so that several servers on one database share it. After a change the old key stays published for a day.
5. **Nothing leaves without protection:** https except on the same computer, no redirects, no `none` to another computer, answers up
   to 256 KB. Private addresses are allowed: the operator chose them. The egress guard stays for addresses a model wrote.
6. **`server.public_url`** is the general public address. Settings with an address of their own keep it, and `media.public_base_url` still
   counts where it was the general one before. Its host is accepted by both listeners, which gives nobody the rights of the owner:
   `local` asks for a loopback name.

## Consequences

- The older `secret` of the alert webhook (`X-Agento-Signature`) stays, because webhook sources of other OneAgento instances check it.
  Both can be used together.
- A webhook without `auth` works as before, also over http inside a home network.
- The key called `mode`, not `type`, because `mcp.clients[].auth` had that name already.

## Not built

- Signed requests with a private key per receiver, or client certificates (mTLS).
- Checking such signatures on the way in: webhook sources still expect `X-Hub-Signature-256` or `X-Agento-Signature`.
