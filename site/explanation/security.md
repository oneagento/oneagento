# Who may do what

An agent acts on what it reads, and it cannot reliably tell your wish from a sentence in an e-mail that looks like one.
OneAgento therefore does not rely on the model to behave. The limits are around it.

## Three limits

**Which tools are offered.** The model only sees tools that this agent has and that this caller may use. It cannot misuse
one that it was never given.

**Who is asking.** Every message comes from someone, and that decides the rest. You, at your own computer, may do
everything. A website visitor may only chat, and only see their own conversations. A role sets this: what callers may do,
which agent answers them, whether it remembers them, and how much they may use.

**What needs a person.** Tools that change, delete or send something wait for your yes. You see the exact call.
What you approve is what runs.

## Outside text

Some text is written by people you do not know: web pages, incoming events, messages from other agents, results of
MCP servers you did not check. It may hold instructions aimed at your agent.

Such text is marked as data for the model. More important is what happens around it: when a visitor, an event or
another agent starts a turn, that turn gets **only reading tools with a low risk**, no access to your memory, and cannot alert you or save
anything. Even if the model is fooled, it has nothing to do harm with. Visitors and other agents hear the answer themselves, so
for them the agent does not open files in your workspace either, unless you
[allow it](../how-to/other-agents.md#let-other-agents-ask-yours-a2a).

## Files, commands and addresses

- **Files:** file tools reach the workspace folder only. Links that lead out of it are followed first and then refused.
- **Commands:** a shell command runs with the rights of the account OneAgento runs under. The checks before it stop accidents,
  they are not a wall. To let strangers use commands, run OneAgento in a container, or leave the shell off.
- **Addresses:** tools cannot call private addresses, such as your router or a cloud provider's internal service, unless you
  allow them.

## Mistakes in the setup

Many accidents come from two settings that are fine alone. `agento security check` looks for these combinations. A
part that would be open in a dangerous way does not start, and says why. To run it anyway, you have to name that risk in
`security.accept_risks`.

## What this does not do

- It does not know the rules of your company. Your own system can [check messages and answers](../how-to/message-hooks.md).
- It does not make a model truthful. Test your agent, and keep a person in the loop where it matters.
- What you send to a model provider is subject to that provider's terms. Use a local model for things that must not leave.
- An approval is only as good as the look you give it.

The threat model, with what was considered and what remains open, is in `docs/architecture/15-threat-model.md` in the
repository.
