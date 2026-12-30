# Prove to other systems that it is your agent

When your agent calls another program, that program needs to know that the call really comes from your agent. Every such address
in the settings takes the same `auth` block. Today that is the alert `webhook`, the [user service](sign-in.md#ask-your-user-service) that knows your users, and the system that
[sees the messages](message-hooks.md).

| `mode` | What the other side gets | Good for |
|---|---|---|
| `signature` | A signature over each message, made with a shared secret | Most receivers: the secret is never sent, and a changed message is noticed |
| `header` | A fixed key in a header you choose | A receiver that already works with API keys |
| `basic` | An id and a secret (HTTP Basic): `client_id`, `client_secret` | Login servers and older systems |
| `oauth_client` | A short-lived token from a login server | Companies with a login server of their own |
| `identity` | A short-lived token that your agent signs itself | Receivers that should hold no secret at all |
| `none` | Nothing | Programs on the same computer only |

The address has to start with `https://`, except on the same computer. Redirects are not followed.

## Sign each message

1. Make a secret: `agento auth new-secret`. It is printed once and not stored.
2. Give it to your agent, and the same one to the receiver: `agento secrets set HOOK_SECRET`. The environment variable
   `HOOK_SECRET`, or a file named in `HOOK_SECRET_FILE`, works too.
3. Name it in the settings:

```yaml [agento.yaml]
notify_router:
  enabled: true
  sinks:
    - name: ops
      type: webhook
      url: "https://example.com/alerts"
      auth: { mode: signature, secret: "${secret:HOOK_SECRET}" }
  routes:
    critical: [ops]
```

Each request carries three headers of the open standard [Standard Webhooks](https://www.standardwebhooks.com): `webhook-id`,
`webhook-timestamp` and `webhook-signature`. The receiver checks them with one of its libraries, here in Node.js:

```js
import { createServer } from 'node:http';
import { Webhook } from 'standardwebhooks';

const webhook = new Webhook(process.env.HOOK_SECRET);

createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  try {
    const alert = webhook.verify(body, req.headers); // throws when it is false, changed or older than 5 minutes
    console.log(alert.text);
    res.end();
  } catch {
    res.writeHead(401).end();
  }
}).listen(8080);
```

`webhook-id` stays the same when a message is sent again. Remember the ids of the last minutes to drop repeats.

**To change the secret** without a gap, put the new one in `secret` and the old one in `previous_secret`. Requests then carry both
signatures. Remove the old one when the receiver has the new one.

## Send a key, or a token of a login server

```yaml [agento.yaml]
notify_router:
  sinks:
    - name: ops
      type: webhook
      url: "https://example.com/alerts"
      auth: { mode: header, name: X-Api-Key, value: "${secret:HOOK_KEY}" }
```

```yaml [agento.yaml]
notify_router:
  sinks:
    - name: ops
      type: webhook
      url: "https://example.com/alerts"
      auth:
        mode: oauth_client
        token_url: "https://id.example.com/oauth2/token"
        client_id: my-agent
        client_secret: "${secret:HOOK_CLIENT_SECRET}"
        scope: "alerts:write"
```

The token is asked for when it is needed, kept until shortly before it ends, and asked for again when it is refused. A login server
that wants id and secret in the form instead of the header needs `client_auth: post`.

## Let the agent sign for itself

```yaml [agento.yaml]
server:
  public_url: "https://agent.example.com"
notify_router:
  sinks:
    - name: ops
      type: webhook
      url: "https://example.com/alerts"
      auth: { mode: identity }
```

Your agent then sends `Authorization: Bearer <token>`: a JWT, signed with ES256 and valid for five minutes. `server.public_url` is
the address of your agent, where the receiver fetches the public key.

The receiver checks it with any JWT library:

```js
import { createRemoteJWKSet, jwtVerify } from 'jose';

const keys = createRemoteJWKSet(new URL('https://agent.example.com/.well-known/jwks.json'));
const { payload } = await jwtVerify(token, keys, {
  issuer: 'https://agent.example.com',
  audience: 'https://example.com/alerts', // the address that is called; refuses tokens made for others
});
```

- **The receiver cannot reach your agent?** `agento auth public-key` prints the key to copy there.
- **The key may have leaked?** `agento auth rotate-key` makes a new one. The old one stays published for a day, so that nothing
  breaks. Restarting is not needed.

## When it does not work

A delivery that fails shows its reason with the alert (`GET /api/v2/notifications`) and in the log:

| Message | What to do |
|---|---|
| `missing secret(s): HOOK_SECRET` | Set it, see step 2 |
| `the signature secret is not 24 to 64 random bytes in base64` | Use one from `agento auth new-secret`. A plain word would be read differently by the libraries on the other side |
| `… is not this computer, so its address has to start with https://` | Put HTTPS in front of the receiver |
| `the login server gave no token: HTTP 401` | Check `client_id`, the secret, and `client_auth` |
| `… answered with a redirect` | Put the final address into the settings |
