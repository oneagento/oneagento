# Add tools with MCP

[MCP](https://modelcontextprotocol.io) servers bring tools for other systems: your calendar, a database, GitHub.

## Connect a server

A server that runs as a program on the same machine:

```yaml [agento.yaml]
mcp:
  clients:
    - { id: files, command: npx, args: ["-y", "@modelcontextprotocol/server-filesystem", "/home/me/notes"] }
```

One you reach over the network:

```yaml [agento.yaml]
mcp:
  clients:
    - id: tracker
      transport: http
      url: https://mcp.example.com/mcp
      headers: { authorization: "Bearer ${secret:TRACKER_TOKEN}" }
```

It connects at once, without a restart. Look at the result, and at tools that were skipped because the name was taken:

```bash
curl -s -H "Authorization: Bearer $TOKEN" $API/api/v2/mcp/clients
```

## Bring your Claude Desktop or Cursor servers

```bash
agento mcp import claude_desktop_config.json
```

Keys in that file move into the secret store.

## Decide what asks first

You did not write the server, so it starts out **untrusted**: tools that are not marked as only reading ask first, and
what they return is shown to the agent as outside text. Once you have looked at it, say so, or decide tool by tool:

```yaml [agento.yaml]
mcp:
  clients:
    - id: tracker
      transport: http
      url: https://mcp.example.com/mcp
      trust: reviewed
      tools:
        create_issue: { permission: approval_required }
        delete_issue: { permission: never }
```

Reading tools of a server you marked as reviewed can also be used for other agents, API keys and visitors, who are told the
answer. If they should not be, set `criticality: mid` for those tools.

## Tell the server who is asking

An order system must know whose orders to show. Do not let the agent pass a customer number: a customer could talk it into another one.
Let the connection say who is asking. `auth.mode` has a way for each kind of server:

| The server | `auth` |
|---|---|
| is yours, and may check a signed token | [`identity`](#identity-a-signed-note-about-the-person) |
| wants a token of its own that your page has | [`forward`](#forward-the-token-your-page-has) |
| knows your agent only, with a token from a login server | `{ mode: oauth_client, token_url: …, client_id: …, client_secret: "${secret:…}" }` |
| knows your agent only, with a fixed key | none; use `headers` |
| has a sign-in of its own in the browser, once for the whole agent | `{ mode: oauth }`, then sign in on the **Tools** page |

With `identity` and `forward` every person has a connection of their own in each conversation, so a server that remembers something about a
connection never mixes people up. All of these need `https://`, except on this computer, and none works for `stdio` servers.

People have to be known to the agent first: see [Let people sign in](sign-in.md). Anonymous visitors are told apart, but nobody knows who they are.

### Identity: a signed note about the person

```yaml [agento.yaml]
server:
  public_url: "https://agent.example.com"
mcp:
  clients:
    - id: orders
      transport: http
      url: "https://orders.example.com/mcp"
      trust: reviewed
      auth: { mode: identity, claims: [email] }
```

Each request carries `Authorization: Bearer <token>`, valid for 5 minutes and for this server only:

```json
{ "iss": "https://agent.example.com", "aud": "https://orders.example.com/mcp",
  "sub": "google-1184", "kind": "login", "role": "member", "email": "mara@example.com",
  "sid": "ses_…", "act": { "sub": "assistant" }, "iat": 1798620000, "exp": 1798620300, "jti": "…" }
```

The server checks it with any JWT library and the public key of your agent, and takes the person from `sub`, never from the arguments of the
tool:

```js
import { createRemoteJWKSet, jwtVerify } from 'jose';

const keys = createRemoteJWKSet(new URL('https://agent.example.com/.well-known/jwks.json'));

async function whoAsks(authorization) {
  const { payload } = await jwtVerify(authorization.replace('Bearer ', ''), keys, {
    issuer: 'https://agent.example.com',
    audience: 'https://orders.example.com/mcp',
  });
  return payload; // sub: the person; kind: how the agent knows them
}
```

- **Give the tool no parameter for the person,** such as a user id or an email address. The agent would ask people for it.
- **Look at `kind`.** `login` and `jwt` are people who signed in, `visitor` is anybody, `operator` is you, `system` is scheduled work for `sub`, and
  `agent` is the agent itself: it only reads the list of tools.
- `sub` is the person the agent works for. When you write into a customer's conversation, it is you, not the customer.
- `claims` adds what the sign-in knows about the person, such as `email` or `name`. Nothing else is sent.
- `header: at_token` puts the token there instead, without `Bearer`. `audience` changes `aud`.
- A server that cannot reach your agent can keep the key: `agento auth public-key`.

### Forward: the token your page has

For a server that follows no standard and wants the token your own sign-in gave to the user:

```yaml [agento.yaml]
mcp:
  clients:
    - id: company_x
      transport: http
      url: "https://mcp.company-x.example/mcp"
      trust: reviewed
      headers: { X-Api-Key: "${secret:COMPANY_X_KEY}" }
      auth: { mode: forward, from: x-user-token, header: x_token }
```

Your page sends the token with every message, and the server gets it as `x_token`:

```js
await fetch('https://agent.example.com/api/v2/messages', {
  method: 'POST',
  headers: { authorization: `Bearer ${agentToken}`, 'x-user-token': companyToken, 'content-type': 'application/json' },
  body: JSON.stringify({ text: 'Where is my order?' }),
});

// Over a WebSocket, where a browser cannot set headers:
socket.send(JSON.stringify({ type: 'message', text: 'Where is my order?', headers: { 'x-user-token': companyToken } }));
```

`from` may be the header that [`ask_url`](sign-in.md#ask-your-user-service) reads. Then one token does both.

- **The token goes to this server only.** The model does not see it, and it is not stored. It is kept in memory while the message is worked on.
- Without a token, or when the server answers 401, the agent asks the person to sign in again.
- A step that waited for a yes needs the token with the yes too: send the same header, or the field `headers` of the `approve` message.
- Sub-agents, scheduled work, Telegram and Discord have no page, so they have no token.
- Does the server show even its list of tools only with a token? Give the agent one for that: `list_token: "${secret:COMPANY_X_LIST}"`.
- **Forward only tokens that the owner of the server gave out.** A Google sign-in belongs to Google's services; sending it to somebody else gives
  them access to more than you think.
- With several agent servers, send all messages of a conversation to the same one (sticky sessions), because the token is in the memory of one.

### What customers may do

A person who signed in from outside gets only reading tools of low risk. Name the others for the agent they talk to, and let them run without a
question only if the server checks that the order belongs to `sub`:

```yaml [agento.yaml]
agents:
  catalog:
    - id: assistant
      trust: { untrusted_tools: { names: [my_orders, cancel_order], max_criticality: mid } }
mcp:
  clients:
    - id: orders
      transport: http
      url: "https://orders.example.com/mcp"
      trust: reviewed
      auth: { mode: identity }
      tools:
        cancel_order: { permission: auto, criticality: mid }
```

## Connect many servers

Every tool's description is sent with each message. With dozens of tools, let the agent load them when it needs them:

```yaml [agento.yaml]
tools:
  deferred: { enabled: true }
```

## Use your agent from an MCP client

The other way round, your agent can be a tool in Claude Desktop, an editor or another program. Have it start
`agento mcp serve-stdio`, with `AGENTO_HOME` set to the instance folder:

```json
{
  "mcpServers": {
    "agento": {
      "command": "node",
      "args": ["/path/to/oneagento/packages/cli/bin/agento.mjs", "mcp", "serve-stdio"],
      "env": { "AGENTO_HOME": "/home/me/pip/.agento" }
    }
  }
}
```

If the agent is already running, the command uses that one, so conversations are shared.
