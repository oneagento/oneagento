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
