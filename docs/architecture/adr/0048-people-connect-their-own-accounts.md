# ADR 0048 — People connect their own accounts

Date: 2026-12-30 · Status: accepted

## Context

"Save the flight to my calendar" needs the calendar of the person who asks. So far a server with OAuth had one sign-in for the whole agent. And a
customer could not confirm a step with their own things: only the operator could, who does not know whether the customer wants it.

## Decisions

1. **`auth.mode: oauth` with `per: user`**: one key per person and server, for calls of that person only. `per: agent` stays the default.
2. **A missing account is one more reason for a call to wait.** It uses the store of approvals, so it survives a restart, runs out, and can be
   refused ("Not now"). Connecting also says yes to the step it was pressed for, which the card shows. Other waiting steps of the person go on if they
   need no yes of their own.
3. **Steps with somebody's own account belong to that person** (`ToolAccount` on a tool; set for `identity`, `forward` and `per: user`). They
   alone see the question and can answer it, also as an untrusted customer. The operator cannot.
4. **The right `connections:own`** is needed for both. It counts only for kinds of callers that are a person: not for visitors, API keys, other agents.
5. **A key lands with the person who allowed it.** The page that begins keeps a secret and sends its hash. The browser comes back with a code that is
   good once, for 2 minutes. The key is fetched only when the code, the secret and the login of the person who began come together. So
   a sign-in link that is sent on connects nothing, neither the account of the victim to the attacker nor the other way round.
6. **A return address per server** (`/connect/callback/<id>`), and a check of `iss`, so the answer of one login server never passes for that of another.
7. **`auth.provider` fixes the login server.** The secret of a provider goes nowhere else, and a tool server that names another one is refused. Login
   servers are reached over https, without redirects, and never on this computer unless the tool server is here too.
8. **Keys are encrypted and bound to person and service,** and to the address of the tool server. Changing the address means connecting again.
9. **One server renews a key at a time** (a claim in the database), because many login servers take a second use of a renewal token for theft and end
   everything. A version keeps a late renewal from replacing a newer connection.
10. **The list of tools** is read with the account of the first person who may change the MCP settings and has connected. It is kept, so it stays
    when that person disconnects. That account is never used for calls of others.
11. Keys end with the person, with the server, and when somebody disconnects; the login server is told where it offers that.

## Consequences

- An operator who took part in a conversation of a customer can no longer allow steps with that customer's account. That is meant.
- Scheduled work uses a connected account, and asks nobody.
- Every call reads the key from the database, so disconnecting works at once on all servers.

## Not built

- Connecting from Telegram and Discord; people are sent to the web app.
- Lists of tools that differ from person to person.
