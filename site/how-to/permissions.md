# Decide what the agent may do

Three questions decide whether a tool runs: is it **offered** to this agent, may this **caller** use it, and must a
person **approve** the call? Why it works this way is explained in [Who may do what](../explanation/security.md).

## See what it has

```bash
curl -s -H "Authorization: Bearer $TOKEN" $API/api/v2/tools
```

The [tools reference](../reference/tools.md) shows each tool's group, what it can do, its risk, and whether it asks first.

## Offer fewer tools

By default an agent gets every tool that is switched on. Narrow it in its entry:

```yaml [agento.yaml]
agents:
  catalog:
    - id: assistant
      tools:
        groups: [file_ops, memory, utility]   # only these groups
        exclude: [delete_file]                # and never this one
    - id: reader
      instruction: You answer questions about the files in the workspace.
      tools:
        modes: [r]                            # only tools that just read
        max_criticality: low
```

Or switch a feature off for the whole instance:

```yaml [agento.yaml]
command_tools: { enabled: false }     # no shell
send_file_tool: { enabled: false }    # no sending files out
```

## Limit it to certain folders

File tools reach the folders in `workspace.roots` and nothing else. The default is `./workspace` in the instance folder.

```yaml [agento.yaml]
workspace:
  roots: ["./workspace", "~/Documents/projects"]
```

An empty list means no limit. Shell commands that name a path outside these folders ask first.

## Change what asks first

- **Creating files:** set `file_ops_tools.ask_all_writes: false` and only replacing, editing, moving and deleting ask.
- **Shell commands:** a few that only read run without asking. `command_tools.auto_approve` is that list; `[]` makes every
  command ask.
- **Opening a web address:** asks first, because an address can carry your data to whoever runs the site. This holds for
  checking a site, pictures and sounds from a link, and looking up another agent. Sites in `egress.auto_approve` need no
  question.
- **MCP tools:** set it per tool, see [Add tools with MCP](mcp.md#decide-what-asks-first).

```yaml [agento.yaml]
file_ops_tools: { ask_all_writes: false }
command_tools: { auto_approve: [] }
egress: { auto_approve: ["status.example.com", "*.intranet.example"] }
```

## Answer a request

In the terminal you type `y` (once), `s` (for this conversation) or `n`. On Telegram and Discord you press a button.
Over the API:

```bash
curl -s -H "Authorization: Bearer $TOKEN" $API/api/v2/approvals
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"decision":"approve_once"}' $API/api/v2/approvals/<approvalId>
```

The other decisions are `approve_session` and `deny`. A request nobody answers expires after a day
(`engine.approval_ttl_minutes`).

## Limit how much one answer may cost

```yaml [agento.yaml]
agents:
  catalog:
    - { id: assistant, budget: { max_steps: 20, max_tokens_per_turn: 200000, timeout_s: 600 } }
```

When a limit is reached, the agent has to answer with what it has; when the time is up, it is stopped. For limits
per person and day, see `tokens_per_day` in [Put a chatbot on a website](public-chatbot.md).

## Check for dangerous combinations

```bash
agento security check
```

It names settings that are harmless alone and dangerous together, for example a bot open to everyone that acts as you.
