# Let people sign in with their own account

This guide lets the agent know who it talks to, so that each person has conversations and a memory of their own, and plugins know
whose order to look up.

| What you have | Use |
|---|---|
| no sign-in yet, or people have an account at Google, GitHub, Microsoft or your company | [a sign-in button](#sign-in-with-google-github-or-your-company): the agent does the whole sign-in |
| your page has a token of the user, and it is signed (JWT) | [`jwt`](#signed-tokens): the agent checks the signature itself |
| your page has a token of the user, and your service has an address that says who it belongs to | [`ask_url`](#ask-your-user-service): the agent asks there |
| something else | a plugin: [a sign-in](plugins.md#a-sign-in-of-your-own) or [a button](plugins.md#a-login-provider-of-your-own) |

`auth.authenticators` is a list: the first entry that recognises the caller decides. `local` is the exception. It makes callers on this
computer the owner, is asked last wherever it stands, and only about callers who send no credential.

## Sign in with Google, GitHub or your company

**1. Register the agent at the provider.** You get a client id and a secret. As callback (redirect) address give

```text
https://agent.example.com/login/callback/google
```

with the address of your agent and, at the end, the name you use in step 2. To try it on your own computer, register
`http://127.0.0.1:14014/login/callback/google` too.

| Provider | Where |
|---|---|
| Google | Google Cloud Console → APIs & Services → Credentials → Create credentials → OAuth client ID → Web application |
| GitHub | Settings → Developer settings → OAuth Apps → New OAuth App. One OAuth app has one callback address |
| Microsoft | Entra admin center → App registrations → New registration → Web |
| Okta, Keycloak and others | a new "web" or "confidential" client for OpenID Connect |

**2. Name it in the settings.** Put the secrets into `secrets.env`, not here.

```yaml [agento.yaml]
server:
  public_url: "https://agent.example.com"
  cors_allow_origins: ["https://shop.example.com"]
auth:
  providers:
    google:
      kind: oidc
      issuer: "https://accounts.google.com"
      client_id: "1234-abc.apps.googleusercontent.com"
      client_secret: "${secret:GOOGLE_CLIENT_SECRET}"
    github:
      kind: github
      client_id: "Iv1.0123456789abcdef"
      client_secret: "${secret:GITHUB_CLIENT_SECRET}"
  login:
    return_to: ["https://shop.example.com"]
  authenticators:
    - { type: operator_token, role: operator }
    - { type: login, role: staff, who: { domains: [example.com] } }
    - { type: login, role: member, who: anyone }
  roles:
    staff: { scopes: ["chat:send", "sessions:own"] }
    member: { scopes: ["chat:send", "sessions:own"], agent: helpdesk, rate_per_minute: 20, tokens_per_day: 100000 }
agents:
  catalog:
    - { id: helpdesk, tools: { modes: [r] } }
```

`return_to` lists the websites that may sign people in. The [web app](web-app.md) of the agent itself needs no entry: it shows the
buttons by itself.

**3. Say who may sign in.** Everybody can have an account at Google or GitHub, so without `who` nobody gets in. The first entry that lets
a person in gives them their role.

| `who` | Lets in |
|---|---|
| `anyone` | everybody with an account there. The role must then be limited to one `agent`, or the server does not start |
| `{ emails: [mara@example.com] }` | these addresses |
| `{ domains: [example.com] }` | addresses of these domains. At Google: accounts that the company manages there |
| `{ claims: { groups: [support, sales] } }` | people about whom the provider says this, one of the values for each name. For Microsoft: `{ claims: { tid: ["<tenant id>"] } }` |

`emails` and `domains` count only addresses the provider has checked. A login server of your own that does not say so
(`email_verified`) needs `trust_email: true`. With `providers: [google]` an entry is for these providers only. A change of `who`
counts as soon as the file is read again (restart, or **Settings → Raw config → Reload from disk** in the web app), also for people who are signed in.

**4. Add the button to your page.** For your own website, `@oneagento/client` does the work:

```js
import { createAgentoLogin } from '@oneagento/client';

const login = createAgentoLogin({ baseUrl: 'https://agent.example.com' });

// When the page loads: signed_in, none, cancelled, failed, unavailable or not_allowed.
const result = await login.finish();

for (const { id, label } of await login.providers()) {
  const button = document.createElement('button');
  button.textContent = `Sign in with ${label}`;
  button.onclick = () => login.start(id);
  document.body.append(button);
}

// Ask for the token before each call: it lasts 15 minutes and is renewed here.
await fetch('https://agent.example.com/api/v2/me', { headers: { authorization: `Bearer ${await login.token()}` } });
```

`login.signOut()` ends this sign-in, and `login.signOut(true)` those on the person's other devices too. Open connections close at once.

| Setting | Default | |
|---|---|---|
| `auth.providers.<name>.label` | the name | The text of the button |
| `auth.providers.<name>.issuer` | | For `kind: oidc`: the address of the login server. For Microsoft `https://login.microsoftonline.com/<tenant id>/v2.0` |
| `auth.providers.<name>.url` | `https://github.com` | For `kind: github`: the address of your GitHub Enterprise Server |
| `auth.providers.<name>.scope` | `openid email profile` | For `kind: oidc`: what to ask the login server for |
| `auth.providers.<name>.user_prefix` | the name and `-` | Start of the user's id in the agent. Changing it makes everybody a new user |
| `auth.login.stay_signed_in_days` | `30` | After this a person signs in at the provider again |

**Good to know**

- The agent keeps the user's id, name, email address and, for `claims`, what the provider said. It does not keep the provider's tokens.
- The same person at Google and at GitHub is two users.
- To stop somebody, take them off `who`. To sign somebody out, delete the sign-in: `GET` and `DELETE /api/v2/auth/sign-ins`. Closing the
  account at the provider ends the sign-in here only when it has to be made again.
- With several servers, the others notice a sign-out within 15 minutes for single calls, and within a minute for open connections.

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

| Setting | Default | |
|---|---|---|
| `jwks_url`, `public_key` or `secret` | | What the signature is checked with. One of them |
| `issuer`, `audience` | | Who made the token, and for whom |
| `header` | `authorization` | Where the token is. With another header, the token is looked for there only |
| `user_claim` | `sub` | The field of the token with the user's id |
| `user_prefix` | `jwt-` | Start of the user's id in the agent |
| `roles_claim`, `role_map` | | Another role for some users: `roles_claim: groups`, `role_map: { vip: vip_member }`. The field may hold a list, or one text with commas or spaces |
| `algorithms` | RS256, RS384, RS512, ES256, ES384, PS256; with `secret`: HS256 | |

### Behind an API gateway

Many gateways check the caller themselves and tell the system behind them who it is, in a signed token in a header of its own. Name
that header, and the agent knows each person:

```yaml [agento.yaml]
server:
  allowed_hosts: ["agent.internal"]      # the name the gateway calls the agent by
  trusted_proxies: ["10.0.0.0/8"]        # the addresses of the gateway, so that limits count people and not the gateway
auth:
  authenticators:
    - { type: operator_token, role: operator }
    - type: jwt
      role: member
      header: x-jwt-assertion
      jwks_url: "https://gateway.internal/jwks"
      issuer: "https://gateway.example.com"
      user_claim: "http://example.com/claims/enduser"
      user_prefix: "gw-"
  roles:
    member: { scopes: ["chat:send", "sessions:own"], rate_per_minute: 20, tokens_per_day: 100000 }
```

- **Only a signed token counts.** A header that just holds a name would let anybody who reaches the agent directly be anybody. For the same
  reason, let only the gateway reach the agent.
- **A token that is not good** is answered with 401, and the log says why: a wrong issuer, no such field, or a token in plain base64, where
  the standard wants base64url and the gateway has a setting for it.
- **Leave `local` out of the list.** It makes the owner of everybody who calls from the same computer without a token.
- **Live answers** need a gateway that passes them on as they come. The agent sends a sign of life every 15 seconds, so that a quiet connection stays open.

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
| `user_prefix` | `ext-` | Start of the user's id in the agent. Every `jwt` and `ask_url` entry and every login provider needs its own. Changing it makes everybody a new user |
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

## Let tools know who it is

A tool server can be told who is asking, or get the user's token, or people connect their own account there, such as their calendar: see
[Tell the server who is asking](mcp.md#tell-the-server-who-is-asking).

## In your page

This is for `jwt` and `ask_url`; the sign-in button has [a helper](#sign-in-with-google-github-or-your-company). Send the token with every call. Over a WebSocket a browser cannot set headers: send it in the first message, whatever `header` says.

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
