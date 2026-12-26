# Your first agent in 10 minutes

You will make a travel companion that runs on your own computer, talks to you in the terminal, writes
files after asking, and remembers what you tell it.

You need Node.js 22.18 or newer, git, and a free key from [OpenRouter](https://openrouter.ai/keys).

## 1. Get OneAgento

It is not on npm yet, so run it from its repository:

```bash
git clone https://github.com/oneagento/oneagento.git
cd oneagento
npm install
alias agento="node $PWD/packages/cli/bin/agento.mjs"
```

The alias lasts until you close the terminal. Add it to your shell's startup file to keep it.

## 2. Make an instance

An **instance** is one agent with its settings, memory and files, all in one folder.

```bash
mkdir ~/pip && cd ~/pip
agento init
```

That creates `~/pip/.agento`. Commands find it as long as you are in `~/pip` or below.

## 3. Give it a model

Store your key. It goes into a file that only you can read, not into the settings:

```bash
agento secrets set OPENROUTER_API_KEY <your key>
```

Add this to the end of `.agento/agento.yaml`:

```yaml [agento.yaml]
providers:
  - { id: openrouter, type: openrouter, api_key: "${secret:OPENROUTER_API_KEY}" }
models:
  - { id: main, provider: openrouter, model: "nvidia/nemotron-3.5-lightning:free" }
positions:
  agent: main
```

A **provider** is where models come from, a **model** is one you want to use, and a **position** is the job
you give it. `agent` is the model that talks to you.

Check it:

```bash
agento doctor
```

You should see `All systems ready.` If not, each problem comes with a line that says how to fix it.

::: tip The model is gone?
Free models come and go. Pick another one that is free and supports tools on
[openrouter.ai/models](https://openrouter.ai/models) and put its name in `model:`.
:::

## 4. Talk to it

```bash
agento chat
```

```text
> What time is it in UTC?
  → get_current_time {}
  ✓ Local : 2026-12-25 09:10:06 (UTC+05:30)
The current UTC time is 2026-12-25 03:40 UTC.
```

The arrow shows that the agent used a **tool**. Now ask for something that changes your computer:

```text
> Create a file packing.md with five things to pack for a weekend by the sea.
The agent wants to run write_file:
  {"file_path":"packing.md", …}
Allow? [y] once  [s] for this conversation  [n] no:
```

It waits for you. Answer `y`, and the file is in `.agento/workspace`. That folder is the only place its file
tools can reach. Type `/exit` to leave.

## 5. Give it a character

Write `.agento/agents/assistant.md`:

```markdown
You are Pip, a cheerful travel companion.
Answer in at most three sentences. Always end with one practical tip that starts with "Tip:".
```

Tell the agent to use it, again in `.agento/agento.yaml`:

```yaml [agento.yaml]
agents:
  catalog:
    - { id: assistant, instruction_file: agents/assistant.md }
```

`assistant` is the agent every instance starts with. You only write what should be different.

## 6. See it remember

```text
> Please remember that I am allergic to peanuts.
  → memory_save {"fact":"User is allergic to peanuts."}
  ✓ Saved to memory: User is allergic to peanuts.
```

Leave with `/exit`, start `agento chat` again, and ask in this new conversation:

```text
> Which snack would you pack for me?
Given your peanut allergy, I'd pack a snack of rice crackers and dried mango pieces. …
```

## 7. Keep it running

```bash
agento run
```

The agent now listens on `http://127.0.0.1:14014` for apps and scripts. Only your own computer can reach it. In a
second terminal, `agento chat` connects to it instead of starting another one. Try:

```bash
agento task "Which files are in my workspace?"
```

Stop it with Ctrl-C.

## Where to go next

- [Decide what the agent may do](../how-to/permissions.md) before you give it more tools.
- [Let it work by itself](../how-to/automation.md) on a schedule, or when something happens.
- [Talk to it on Telegram or Discord](../how-to/chat-channels.md).
- [How it works](../explanation/how-it-works.md), if you want the whole picture first.
- `examples/` in the repository has five complete agents to copy.
