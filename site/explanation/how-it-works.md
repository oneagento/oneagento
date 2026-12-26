# How it works

OneAgento is one program that becomes the agent you describe. The description is a folder: settings, prompts, skills and
documents. No part of it is code, so the same program can be a private assistant in one folder and a public chatbot in the
next.

## From a message to an answer

1. A message arrives from the terminal, the API, a chat app, another agent, or a schedule.
2. OneAgento works out **who** sent it, and from that what the sender may do. A chat app cannot skip this step, and neither can
   another agent.
3. The message joins its **conversation**. Each conversation handles one message at a time, so two messages in a row do not
   get in each other's way. Different conversations run side by side.
4. The model gets the prompt, the conversation, what the agent remembers about this person, and the tools that are allowed
   here. It answers, or asks for a tool.
5. OneAgento runs the tool and gives the model the result. This repeats until there is an answer or a limit is reached.

Those rounds are called a **turn**. Everything that happens in it is stored before anyone is told about it, which has
a useful effect: if the machine stops in the middle, the turn goes on after the restart.

## When it has to wait

Some steps take long: a person has to approve, a helper is working, a video is being made. The turn then stops and
the question is stored with the conversation. Nothing runs or holds memory meanwhile. You can answer hours later, from
another device, even after a restart.

## When the conversation gets long

Models can read only so much at once. Before that limit, OneAgento replaces the older part with a summary and keeps the newest
messages as they are. The complete conversation stays stored: the agent can search it, and you can read it. Only what is sent
to the model gets shorter.

## When something is broken

A mistake in the settings or a server that is down should not stop everything. The affected part switches off and says why;
the rest works. `agento doctor` and `/health` list each part with its problem and what to do.

There is one exception. When a setup would be dangerous, such as an open bot that acts as you, that part refuses to
start.

## The parts

- **Core.** Conversations, turns, tools, memory, settings and sign-in are always there.
- **Channels.** Terminal, HTTP and WebSocket, Telegram, Discord, MCP, A2A and P2P are ways in. They hold no logic of their own,
  so the agent behaves the same everywhere.
- **Plugins.** Pictures, speech, video, the full-screen terminal and Redis are added when needed.
  `agento plugin list` shows them.

The design behind this is described in `docs/architecture` in the repository.
