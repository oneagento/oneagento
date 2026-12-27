# ADR 0026 — The terminal app: `agento tui`, an Ink client of the agent's API (P7-07)

Date: 2026-12-18 · Status: **Accepted** (implements decision N7 / D10, architecture 08 §5, spec 01
§4.18 CLI-200–215 and spec 10 §4.6 CH-065–070; follows ADR 0020)

## Context

Python's TUI (`core/agent/tui*.py`, about 3,500 lines) is a Textual app that runs inside the
CLI channel. It calls the engine directly and has seven configuration tabs shaped like Python's
config. Its keys are listed in CLI-201: F2 clears the log, F3 opens help, F4 opens logs and F5
opens the session list.

Decision N7 says the Node TUI uses Ink and lives in its own package, `@oneagento/tui`, and the plain
CLI channel stays in core. Architecture 08 §5 says the TUI is a client of the same WebSocket and
API as other surfaces (`agento tui [--connect URL]`), never a separate runtime.

## Decisions

1. **Separate optional package `@oneagento/tui`** under `plugins/tui`:
   - It is never in the server image; layer-check enforces this.
   - Dependencies: `ink` 8 and `react` 19.
   - The components use `React.createElement`, not JSX. Node runs the workspace's `.ts` files
     directly and cannot strip JSX.
   - `agento plugin add @oneagento/tui` works like any optional plugin. Its feature only tells
     doctor that `agento tui` is available; it adds nothing to the agent.
2. **Always a client.** `agento tui` picks its agent in this order:
   - `--connect URL` with `--token` or `AGENTO_TOKEN`: that agent, which may be remote.
   - An agent already running on this folder: it uses `state/server.json` and the admin token.
   - Otherwise it starts the agent in this process, listening as `agento run` does, and connects
     to it over loopback. Every log goes to `logs/tui.log`, never to the screen (CH-065). The ring
     behind `GET /api/v2/logs` still feeds the log viewer.

   In every case there is one code path: `connect()` (WebSocket `agento.v2` plus HTTP with a
   bearer token). If the package is missing, `agento tui` says how to install it, and
   `agento chat` still works.
3. **What it shows (CLI-200–207).** The engine events of the active conversation are rendered
   by a pure reducer (`state.ts`) that follows CH-070:
   - **Streaming:** the answer streams as it arrives; the final text is shown only when nothing
     streamed.
   - **Tools:** the tool-call preview is `args.instruction`, else the arguments as JSON (300
     characters). Results are clipped to 1,200 characters and 30 lines, and list their files.
   - **Approvals:** shown with the four `/approve` answers.
   - **Other lines:** compaction, retries, errors and model switches.

   The layout follows CLI-200: a header (clock and status), an optional conversation list, the
   chat, the `/` menu, a multi-line input, a sidebar and a footer of keys. The sidebar shows:
   - model and session;
   - turns and tokens, with input/output tokens per model, counted from `model.call` events;
   - workers and MCP servers;
   - unread alerts and active schedules;
   - a badge for warnings and errors.

   The palette is Python's dark GitHub-like one.
4. **Keys and input:**
   - **Keys:** Enter sends; Alt+Enter, Ctrl+J and Shift+Enter (in terminals that report it) add a
     new line; Up/Down recall what you typed; PageUp/PageDown scroll.
   - **Function keys:** Ink reports F-keys with no flag of its own, so the app reads them from
     Ink's input stream in their xterm, VT100, Linux-console and kitty forms. Ctrl+L also clears.
   - **Input state:** the input lives in a ref, because keys can arrive faster than React
     renders.
   - **Text and Enter in one chunk:** a real terminal may deliver text and Enter together; this
     was seen in a live pty run. A chunk that ends in a single carriage return counts as text
     plus Enter. A pasted block of several lines stays in the box and is not sent.
5. **Slash commands (CLI-204/205) over the API.** The menu opens on `/` or `/word`;
   `/approve <prefix>` lists pending approvals.
   - `/new [purpose]`: the purpose becomes the conversation's title.
   - `/sessions`, F5: switch to a conversation, which subscribes to it and replays its last 100
     messages.
   - `/history`: a modal with Conversation, Stats and Raw tabs.
   - `/model <id>` and `/model default`: switch the conversation's model through the new route
     `PUT /api/v2/sessions/{id}/model`, which is the one architecture 08 lists. It checks that
     the model exists and is a chat model, and emits `session.model_changed`.
   - `/compact [focus]` (TST-0215), `/heartbeat <note>`, `/cancel`.
   - `/rebuild`: settings apply live, so it says so.
   - `/approve <id> once|session|deny|<text>`. Node has three decisions, so free text denies the
     call and sends the text as your next message. Python passed it to the tool as instructions.
   - `/models` and `/mcp` print lists.
   - `/env`: secrets, set or missing; set and delete them; values are never shown.
   - `/config [section]`: view the effective settings and change one with `path = value`
     (JSON values allowed; an empty value resets the path). The result shows its impact,
     coloured: live, next turn, new conversations, or restart.
   - `/logs`, F4: warnings and errors, and conversation logs. Python's Jobs tab has no Node
     equivalent.
6. **Not ported:**
   - Python's seven config tabs. They edit Python-shaped sections; the section viewer and editor
     above covers every Node setting.
   - The `s/Skill` and `f/path` input prefixes. In Node, skills and files are tools the agent
     uses under its own policy.
   - The standalone REPL, which spec 01 §4.19 marks as dead.

## Consequences

- No new native code. Ink and React are in only this optional package (about 40 packages).
- Tests:
  - the reducer and menu (6), and the Ink app driven by keystrokes against a fake client (7);
  - CLI tests for `agento tui`: missing package, `--connect`, and starting in-process with
    logs going to a file;
  - an end-to-end run against a real agent over its socket: chat, approval, tool run, model
    switch, and a refused wrong token;
  - API tests for the model route.
- Live on 2026-12-18 in a 130×42 pseudo-terminal driven by `expect`, with free OpenRouter
  models:
  - the answer streamed ("The capital of France is Paris.");
  - `/models` listed both models;
  - `/model alt` showed the provider's rate limit as two retries and a clear error;
  - `/model default`, then a second answer ("5");
  - F3 opened help, and F5 opened the conversation list.
