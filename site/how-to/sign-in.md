# Let people sign in with their own account

Your website or app has users already. This guide lets the agent know them, so that each has conversations and a memory of
their own, and plugins know whose order to look up.

Your page sends the user's token with every call. The agent finds out who it belongs to in one of three ways:

| Your sign-in service | Use |
|---|---|
| gives out signed tokens (JWT) | [`jwt`](#signed-tokens): the agent checks the signature itself |
| knows its own tokens only, and has an address that says who a token belongs to | [`ask_url`](#ask-your-user-service): the agent asks there |
| neither | [a plugin](plugins.md#a-sign-in-of-your-own) |

`auth.authenticators` is a list: the first entry that recognises the caller decides. `local` is the exception. It makes callers on this
computer the owner, is asked last wherever it stands, and only about callers who send no credential.

## Signed tokens

```yaml [agento.yaml]
auth:
  authenticators:
    - { type: operator_token, role: operator }
    - type: jwt
      role: member
      jwks_url: "https://login.example.com/jwks.json"
      issuer: "https://login.example.com"
      audience: my-agent
  roles:
    member: { scopes: ["chat:send", "sessions:own"], rate_per_minute: 20, tokens_per_day: 100000 }
```

Set `issuer` and `audience`. Without them, tokens made for other programs would be accepted too.

## Ask your user service

```yaml [agento.yaml]
auth:
  authenticators:
    - { type: operator_token, role: operator }
    - type: ask_url
      role: member
      url: "https://users.example.com/me"
      header: x-shop-token
      user_id: data.user.id
      user_prefix: "shop-"
  roles:
    member: { scopes: ["chat:send", "sessions:own"], rate_per_minute: 20, tokens_per_day: 100000 }
```

The page sends the token as `x-shop-token: …`. The agent calls `https://users.example.com/me` with
`Authorization: Bearer <token>`:

- **An answer with a user id** in the field `data.user.id`: the caller is the user `shop-<id>`.
- **401 or 403:** the token is not good. The caller hears 401.
- **Anything else, or no answer:** nobody can tell. The caller hears **503** and should keep the token and try again.

| Setting | Default | |
|---|---|---|
| `url` | | `https://`, except on this computer. Redirects are not followed |
| `header` | `authorization` | Where your page puts the token. Not `cookie`: browsers send cookies along with requests that other websites make |
| `send_header` | `authorization` | Where your service expects it, for example `x-session` |
| `user_id` | `id` | The field with the user's id. Use one that never changes and is never given to somebody else, so not the email address |
| `user_prefix` | `ext-` | Start of the user's id in the agent. Every `jwt` and `ask_url` entry needs its own. Changing it makes everybody a new user |
| `roles_field`, `role_map` | | Another role for some users: `roles_field: groups`, `role_map: { vip: vip_member }` |
| `attributes` | | More about the user, for plugins: `{ email: data.user.email }` |
| `cache_seconds` | `60` | How long a good answer is kept. A sign-out in your service can take this long to be noticed here |
| `timeout_seconds` | `5` | |
| `max_refused_per_minute` | `30` | Wrong tokens per address and minute, before the agent stops asking for that address |
| `auth` | | How the agent proves to your service who is asking, as in [Prove to other systems that it is your agent](prove-identity.md) |

Credentials of the agent itself, such as the admin token and API keys, are never sent to your service.

**OAuth token introspection** (RFC 7662), as many login servers offer it:

```yaml [agento.yaml]
auth:
  authenticators:
    - { type: operator_token, role: operator }
    - type: ask_url
      role: member
      style: introspection
      url: "https://login.example.com/oauth2/introspect"
      auth: { mode: basic, client_id: my-agent, client_secret: "${secret:LOGIN_CLIENT_SECRET}" }
  roles:
    member: { scopes: ["chat:send", "sessions:own"], rate_per_minute: 20, tokens_per_day: 100000 }
```

`user_id` is then `sub` unless you set it.

## In your page

Send the token with every call. Over a WebSocket a browser cannot set headers: send it in the first message, whatever `header` says.

```js
const socket = new WebSocket('wss://agent.example.com/api/v2/ws', ['agento.v2']);
socket.onopen = () => socket.send(JSON.stringify({ type: 'auth', token: shopToken }));
```

| The agent answers | Your page should |
|---|---|
| 401, or closes the socket with 4401 | ask the user to sign in again |
| 503 (`sign_in_unavailable`), or closes with 1013 | keep the token and try again in a few seconds |
| 429 | wait for the time in `Retry-After` |

If the page comes from another address than the agent, add it to `server.cors_allow_origins`.

## Check it

```bash
curl -s -H "x-shop-token: $SHOP_TOKEN" $API/api/v2/me
```

shows the user, the role and what they may do. When it says 401 although the token is good, look at the log: an answer without a usable
user id is reported there with the field the agent looked in.
