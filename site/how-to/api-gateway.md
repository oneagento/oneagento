# Run it behind an API gateway

Many companies let nothing be called directly: an API gateway stands in front, checks the callers, counts their calls and publishes
each service under a path of one address, such as `https://api.example.com/support/1.0`. An agent works there without a plugin,
because it follows the standards these products use. Nothing here depends on one product.

Is it only a proxy that adds HTTPS? Then [Run it on a server](server.md#put-https-in-front) is enough.

## What the gateway has to do

| | Why |
|---|---|
| Cut off its own path: `/support/1.0/api/v2/me` arrives as `/api/v2/me` | The agent does not know the path in requests |
| Pass answers on while they are written (Server-Sent Events), without collecting them first | Otherwise the whole answer appears at the end |
| Pass WebSockets on, for the web app and for clients that use them | The chat of the web app is one |
| Keep a quiet connection open for more than 15 seconds | The agent sends a sign of life every 15 seconds |
| Be the only way to the agent | The agent should be in a network only the gateway reaches |

## Tell the agent about it

```yaml [agento.yaml]
server:
  host: 0.0.0.0
  public_url: "https://api.example.com/support/1.0"   # with the path
  allowed_hosts: ["agent.internal"]                   # the name the gateway calls the agent by
  trusted_proxies: ["10.0.0.0/8"]                     # the addresses of the gateway, so that limits count people and not the gateway
```

`public_url` goes into every link the agent gives out: where people return to after signing in, files, webhooks and its address for other
agents. Pages from that address may call the agent too, even when the gateway changes the Host name on the way.

## Let programs and apps in

The gateway checks the caller and tells the agent who it is, in a signed token in a header of its own. Name that header, and the agent
knows each person and keeps their conversations apart:

```yaml [agento.yaml]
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

All settings of `type: jwt` are in [Let people sign in](sign-in.md#signed-tokens).

- **Only a signed token counts.** A header that just holds a name would let anybody who reaches the agent directly be anybody.
- **A token that is not good** is answered with 401, and the log says why: a wrong issuer, no such field, or a token in plain base64, where
  the standard wants base64url and the gateway has a setting for it.
- **Leave `local` out of the list.** It makes the owner of everybody who calls from the same computer without a token.
- **Set `audience`** when the gateway puts one into the token. Otherwise a token it made for another service is accepted here too.

Programs then use the gateway's address and its access token, and the normal paths after that:

```bash
curl -H "Authorization: Bearer $ACCESS_TOKEN" https://api.example.com/support/1.0/api/v2/me
```

The answer names the person, for example `"userId": "gw-mara"`.

## Open the web app through it

The [web app](web-app.md) is then at `https://api.example.com/support/1.0/ui/`, with the slash at the end. A browser that opens a page
cannot send an access token along, so one of these is needed:

- **People sign in at the gateway.** It shows its own login page, remembers the browser with a cookie, and sends the signed token from above
  with each request. The web app then asks for nothing. What people may do comes from their `role`.
- **People sign in at the agent.** Publish the agent a second time, under another path and without the gateway's check, and let the
  gateway pass the `Authorization` header on. The agent checks everybody itself: with a one-time code from `agento pair`, or a button
  such as [Sign in with Google](sign-in.md#sign-in-with-google-github-or-your-company). Use this path as `public_url`.

With either, these paths must be open without the gateway's check, because a browser comes to them from another website:
`/login/*`, `/connect/callback/*`, `/oauth/callback` and `/media/*`. Each link there works only for a short time. At the login provider,
register the address with the path: `https://api.example.com/support/1.0/login/callback/google`.

## Several agents at one address

Give each agent a path and a `public_url` of its own. The web app keeps the sign-ins of the agents apart, and in one database
[`storage.prefix`](server.md#several-agents-in-one-database) keeps their tables apart.

For a browser, however, everything at `https://api.example.com` is one website. A page of another service there could read what the web
app keeps. Use a host name per agent if you do not trust every service at that address.

## When it does not work

| You see | Reason |
|---|---|
| 421, `host_not_allowed` | The gateway calls the agent by a name that is not in `allowed_hosts` |
| 403, `origin_not_allowed`, in the web app only | `public_url` is missing, or has another scheme, host or port than the browser shows |
| 401 from the agent | The log of the agent gives the reason. Nothing in the log: the header did not arrive, or `header` has another name |
| 401 from the gateway | The access token is missing. The agent's answers have the type `application/problem+json`; others are the gateway's |
| 404 on every path | The gateway passes its own path on |
| The page opens but the chat does not connect | The gateway does not pass WebSockets on |
| The answer appears all at once | The gateway collects answers before it passes them on |
| 429 for everybody together | `trusted_proxies` does not name the gateway |

## Models behind a gateway

When the agent itself may reach models only through a gateway, see
[Use models behind a gateway of your company](models.md#use-models-behind-a-gateway-of-your-company).

## Example: WSO2 API Manager

These names come from its documentation (4.4); we have not tried them with the product yet. In `deployment.toml`:

```toml
[apim.jwt]
enable = true
encoding = "base64url"
```

The agent then finds each person like this:

```yaml [agento.yaml]
auth:
  authenticators:
    - { type: operator_token, role: operator }
    - type: jwt
      role: member
      header: x-jwt-assertion
      jwks_url: "https://gateway.internal:8243/jwks"
      issuer: "wso2.org/products/am"
      user_claim: "http://wso2.org/claims/enduser"
      user_prefix: "gw-"
  roles:
    member: { scopes: ["chat:send", "sessions:own"] }
```

If the gateway has a certificate that only your company knows, start the agent with `NODE_EXTRA_CA_CERTS=/path/to/ca.pem`, or it cannot
read the keys.
