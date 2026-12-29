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

## Let your own server know who is asking

A server that keeps things per person, such as orders or bookings, must know whose they are. Do not let the agent pass a
customer number: a visitor could talk it into another one. Switch on `share_caller` instead:

```yaml [agento.yaml]
mcp:
  clients:
    - { id: orders, transport: http, url: "http://127.0.0.1:4000/mcp", trust: reviewed, share_caller: true }
```

Each tool call then carries the caller in its `_meta` field. The agent can neither see nor change it:

```json
{ "oneagento/caller": { "userId": "visitor-…", "kind": "visitor", "sessionId": "ses_…" } }
```

`userId` stays the same for one browser, or one signed-in user. In a server made with the MCP SDK:

```js
server.registerTool('my_orders', { description: 'Orders of the person asking.', inputSchema: {} }, (_args, extra) => {
  const caller = extra._meta?.['oneagento/caller'];
  return { content: [{ type: 'text', text: JSON.stringify(ordersOf(caller.userId)) }] };
});
```

Your server believes whoever calls it, so let only the agent reach it: on the same machine, or with a secret in `headers`.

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
