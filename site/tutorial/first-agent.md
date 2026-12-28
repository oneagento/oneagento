# Your first agent in 10 minutes

You will make a travel companion that runs on your own computer, talks to you in the terminal, writes
files after asking, and remembers what you tell it.

You need Node.js 22.18 or newer and a free key from [OpenRouter](https://openrouter.ai/keys).

## 1. Get OneAgento

```bash
npm install -g oneagento@next
```

The package is called `oneagento`, the command `agento`. `@next` asks for the newest trial version.

## 2. Set it up

```bash
mkdir ~/pip && cd ~/pip
agento setup --here
```

It asks where your models come from (press Enter for OpenRouter), for your key, which is not shown while you type, and for a
model. The free ones come first. Then it tries the model, and saves your choices only when it has answered. Say no to the
browser, Telegram and the chat for now.

You now have an **instance**: one agent with its settings, memory and files, all in the folder `~/pip/.agento`. Commands find
it as long as you are in `~/pip` or below. Without `--here`, the agent lives in your user folder and is found from everywhere.

## 3. Look at what it wrote

Open `.agento/agento.yaml`. At the end it says something like this:

```yaml [agento.yaml]
providers:
  - { id: openrouter, type: openrouter, api_key: "${secret:OPENROUTER_API_KEY}" }
models:
  - { id: main, provider: openrouter, model: "nvidia/nemotron-3.5-lightning:free" }
positions:
  agent: main
```

A **provider** is where models come from, a **model** is one you want to use, and a **position** is the job
you give it. `agent` is the model that talks to you. Your key is not here: it is in `secrets.env`, a file that only you can
read. If you took the backup models, they are here too, and `fallback` names them.

Check it:

```bash
agento doctor
```

You should see `All systems ready.` If not, each problem comes with a line that says how to fix it.

::: tip The model is gone?
Free models come and go. Run `agento setup` again and choose another one.
:::

## 4. Talk to it

```bash
agento chat
```

```text
> What time is it in UTC?
  → get_current_time {}
  ✓ Local : Fri 2026-12-25 09:10:06 (Asia/Colombo, UTC+05:30)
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

## 7. Ask it what else it can do

```text
> Can I write to you on Telegram?
  → about_myself {}
Not yet: the Telegram bot is switched off. To turn it on, create a bot with @BotFather, …
```

The agent looks at its own setup and tells you what is on, what is off, and the steps to turn something on.

## 8. Keep it running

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
