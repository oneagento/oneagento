# ADR 0050 — An agent behind an API gateway, and models behind one

Date: 2026-12-31 · Status: accepted

## Context

Companies put an API gateway in front of their services, and often another one between their programs and the models. The products differ,
the standards they use do not: a signed token (JWT) with published keys, OAuth client credentials, Server-Sent Events.

## Decisions

1. **Settings for the standards, nothing for a product.** What differs is a name: of the header, of the field with the user.
2. **`type: jwt` reads one header (`header`).** With a header of its own, `Authorization` is not looked at: it belongs to the gateway.
3. **A bad token in that header is refused, not passed over.** The chain knows which usual headers hold a credential, but not this one, and the
   caller could otherwise become `local`, the owner. The log gives the reason, except for a token that ran out. A posture warning names
   `local` next to such an entry.
4. **A header that only holds a name is never believed.** Whoever reaches the agent directly could write one.
5. **Providers take the `auth` block of every other configured address**, without the modes that prove a message (`signature`) or nothing (`none`).
   So the llm package uses the auth package, in the same layer; auth knows nothing of models.
6. **Adapters get a stand-in key, and `fetch` swaps it for the real proof when sending.** Each adapter knows where a key belongs and to which hosts
   it may go (not to the host a picture is downloaded from), and that knowledge stays in one place. It works for adapters of plugins too.
7. **A refused token is replaced once.** A login server that is down counts as a passing failure: it is tried again and the fallback models take over.
   A refusal there is a wrong setting and is not tried again.

## Consequences

- The mock gateway of the testkit shows that we follow the standards. It says nothing about a product; that needs a try with the real one.
- `headers` of a provider still takes no secrets; `auth: { mode: header }` does.

## Not built

- The agent under a path of the gateway for the web app and sign-in links.
