# ADR 0037 — Parity sign-off: how it is done, and what stays different

Date: 2026-12-25 · Status: **Accepted**

## How

Each of the 1,135 criteria in spec 16 ends in one of three ways:

- **Covered:** a Node test checks the same behaviour, and names the criterion. The test is read first; a similar title is
  not enough.
- **Different on purpose:** a note says why, and points to a decision.
- **A gap:** fixed with a test now, or an issue when it can wait, which the waiver names.

The work goes in parts: (1) boot, configuration, storage, HTTP API and what was left of other areas, (2) agent runtime,
(3) tool framework, (4) tool catalogue and engine core, (5) the sign-off.

## Decisions made along the way

1. **A value of the wrong type is not converted.** It is reported with its place, and the default is used. Python turned
   `"42"` into 42 and `"fifty"` silently into the default. The environment has only text, so there the setting decides:
   `4711` is a number for a port and text for a model name.
2. **One log level** for terminal and file, changeable while running, instead of a quiet terminal beside a full file. A
   problem at start is in the startup report, whatever the level.
3. **OneAgento does not name itself to model providers.** Python sent its name to OpenRouter.
4. **Connections to MCP servers belong to the instance.** All conversations share them; a conversation switches tools on
   and off, not connections.
5. **Untrusted input reads, and changes nothing that stays.** It gets tools that only read and are of low risk, where
   Python offered `notify_user` alone. It never reaches memory or past conversations, raises no approval or alert, and
   does not switch the conversation to another agent (`escalate_tier`): that would outlast the turn.
6. **A list an agent sets replaces its parent's** along `extends`. Python joined tool lists, so a child could only add.
7. **OneAgento does not answer in the model's place.** Python wrote "completed but produced no text output" when a model
   said nothing; here that is a failure with its reason.
8. **A plugin cannot stop a compaction.** A hook adds a section to the summary. Python's veto could leave a conversation
   growing until the provider refused it.
9. **A server's own hints decide only what may run without asking when they say "read-only".** Python kept every MCP tool
   behind an approval that was never enforced (spec 06 D-21). Here the rule is enforced, so tools that say they only read
   run at once, at risk `mid`, which keeps them from untrusted input. A tool that calls itself both read-only and
   destructive counts as destructive.
10. **An agent's selection has the last word on its tools.** Python's pinned tools passed any rule. Here `core` and
   `tools.deferred` only decide what is shown at once. An agent that may not use `load_tools` (a list of names, a sub-agent)
   is shown everything it may use, because it could not load the rest.
11. **A tool that did not do what it was asked is a failed call,** with the reason as its text: a refusal, a missing service,
   a wrong name. Finding nothing is an answer. Python read the first word of the text.
12. **No `sleep_wait`.** Approvals, sub-agents and long jobs resume the turn by themselves, a finished background command
   starts one, and `schedule_task` with `in_seconds` comes back to the conversation after a time.
13. **An agent cannot ask for a command with fewer limits.** Python had `dangerously_disable_sandbox`, with an approval of
   its own. Here the operator's settings hold for every command (`command_tools.env_mode`, `workspace.roots`).
14. **An MCP server the agent adds is saved first, and the saved setting connects it.** Python did the two side by side and
   could end with one and not the other. A server that cannot be reached is retried and shown on `/health`.
15. **Services are made once.** Python's registry made a service on every request and counted versions, so that settings
   could swap it. Here a service lives as long as the process and reads its settings when it uses them, or listens to them.
16. **An outside caller does not get the files of the shared workspace** (owner, 2026-12-26). Other agents, API keys, visitors and
   strangers in an open channel hear the answer themselves, so a file read for them has left the machine. They get the file
   tools only if the agent's `trust.untrusted_tools` names them or their group, or if they have a folder of their own
   (`workspace.per_user`). Outside content in the owner's conversations may still have files read: the owner gets the
   answer. The rules for the MCP servers `filesystem` and `git` rate reading `mid` for the same reason.
17. **The agent asks before it opens a web address on a site nobody listed** (owner, 2026-12-26). Python did not ask. The
   model writes the address, and an address can carry the text of a file to whoever runs the site. The rule holds for
   `http_check`, pictures and sounds from a link (also a picture that a video provider opens), `a2a_discover_agent`, and MCP
   tools whose rule names the parameter with the address (`address`; the ready-made rules `fetch` do). Hosts in
   `egress.auto_approve` need no question, and only the operator can change that list. A call nobody approved never follows a
   redirect to a host that is not listed; an MCP server or a video provider follows redirects as it likes. Outside callers
   cannot be asked, so for them an address that is not listed is refused.
