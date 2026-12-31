# Put a chatbot on a website

Visitors get an agent that answers from your documents and can do nothing else. The quickest start is to copy
`examples/website-chatbot` from the repository and change the texts.

## 1. Start from the profile

```bash
agento init --profile public_chatbot
```

The [profile](../reference/profiles.md) sets this up for you: visitors without an account, an agent called `kb_reader` with
low-risk reading tools only, no shell and no file tools, limits per visitor, and conversations deleted after 30 days.

## 2. Say what it is for

```yaml [agento.yaml]
profile: public_chatbot
agents:
  catalog:
    - { id: kb_reader, instruction_file: agents/shop.md, budget: { max_steps: 8 } }
knowledge:
  bases:
    - { id: shop, description: "Opening hours, delivery and returns", sources: [knowledge] }
server:
  cors_allow_origins: ["https://www.example.com"]   # your website
  allowed_hosts: ["chat.example.com"]               # the address the chatbot is reached at
```

In `agents/shop.md`, say what it should do when the documents have no answer. Otherwise it may guess.

## 3. Test it before visitors do

Write a few questions with the answers you expect and run them: [Test your agent](evals.md).

```bash
agento eval
agento security check
```

## 4. Put it on the internet

With Docker, `deploy/website` in the repository is this whole setup: the example agent, and Caddy for HTTPS. Caddy passes on
only the addresses that visitors need.

Otherwise run it [on a server](server.md) behind a proxy that adds HTTPS. Tell it which proxy to believe, so that limits count
visitors and not the proxy:

```yaml [agento.yaml]
profile: public_chatbot
server:
  trusted_proxies: ["10.0.0.5"]
```

## 5. Connect your page

A visitor first gets a token, then sends messages with it. Keep the token in the browser, so that the conversation goes on
after a reload.

```js
const api = 'https://chat.example.com';
const { token } = await (await fetch(`${api}/api/v2/auth/visitor`, { method: 'POST' })).json();

const reply = await (await fetch(`${api}/api/v2/messages`, {
  method: 'POST',
  headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  body: JSON.stringify({ text: 'When are you open?', wait: true }),
})).json();
console.log(reply.text, reply.sessionId);
```

Send the next message to `/api/v2/sessions/<sessionId>/messages` to continue. To show the answer while it is written, see
[Write a client](clients.md).

## Change the limits

```yaml [agento.yaml]
profile: public_chatbot
auth:
  roles:
    visitor: { rate_per_minute: 10, tokens_per_day: 50000 }
```

The rest of the role stays as the profile has it. Most settings of this profile are locked while it runs: edit the file, then
restart or run `agento config reload`.

## Let your own users sign in

People who have an account in your app can be known by name. Accept the tokens of your sign-in service:

```yaml [agento.yaml]
profile: public_chatbot
auth:
  authenticators:
    - { type: operator_token, role: operator }
    - { type: visitor, role: visitor }
    - { type: jwt, role: member, jwks_url: "https://login.example.com/jwks.json", issuer: "https://login.example.com", audience: my-chatbot }
```

Each user then has conversations and a memory of their own. No signed tokens? The agent can ask your user service instead, or
do the sign-in itself with a "Sign in with Google" button: see [Let people sign in with their own account](sign-in.md).
