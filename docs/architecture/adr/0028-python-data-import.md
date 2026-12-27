# ADR 0028 — Importing a Python AgentO instance (P8-01)

Date: 2026-12-18 · Status: **Accepted**

## Context

D-MIG settled this: Node does not read Python data at runtime. Instead, a one-time importer
(`agento migrate import`) brings an existing Python instance across. Spec 09 §4.11 and §10.10
and architecture 10 §8 list what must come over.

A survey of the current Python code (HEAD f1b176b) corrected the spec in several places:
- **Messages.** `lc_json` holds LangChain's `{type, data}` envelope. `content` can hold the Python
  repr of non-text blocks, so it is unusable for anything but plain text.
- **One model reply, two rows.** A reply that calls tools is stored twice: a `tool_call` row with
  the whole AIMessage, plus an `ai` row with only its text and a NULL `lc_json`.
- **Human messages** carry the `<turn_context>` block inside `lc_json`.
- **Tool media.** Media made by tools sits as base64 inside the ToolMessage `artifact`; no
  message refers to a `media_id`. No path ever lets a person send media in.
- **Scheduler.** `scheduler.db` is at `<root>/session_db/scheduler.db` with the shipped
  config.yaml. Its timestamps are `…Z` without fractions. A recurring job makes a new row each
  time it fires.
- **Memory.** The default memory backend is `rag`: records live in Chroma, by default in a
  folder shared by every instance on the computer. Old records have no `user_id`.
- **Two agent keys.** P2P and team rosters use `<engine.db dir>/agent_key.pem`; A2A uses
  `<root>/state/agent_key.pem`.

## Decisions

1. **The command.** `agento migrate import --from <python instance root>` writes nothing by
   default: it prints what it found and what it would do. `--apply` does the import.
   - It runs with the Node agent stopped: it holds the instance lock, like `agento run`.
   - The Python agent must be stopped too. The Python databases are opened read-only.
   - Options:
     - `--user <python>=<node>` maps user ids. Python's default user (`engine.default_user_id`,
       else `default_user`) maps to the Node default user unless told otherwise.
     - `--memory-export <file>` names the Chroma export (decision 6).
     - `--replace-key` (decision 7).
     - `--no-workspace` (decision 9).
     - `--json` prints the report as JSON.
2. **Ids are kept, so running it again adds nothing twice.**
   - Python session ids, message ids, turn ids, schedule ids, key ids and device ids become the
     Node ids.
   - Anything that already exists is skipped and counted.
   - A session is imported whole or not at all: one transaction per session.
   - A Python conversation whose id a Node conversation already uses, without Python's messages,
     is imported beside it as `<id>-python`. This happens with the heartbeat archive when Node's
     heartbeat ran first. Schedules, alerts and contacts follow the new id.
3. **Conversations.** Each message is rebuilt from `lc_json`; `content` is used only when
   `lc_json` is NULL.

   | Python row | Node message |
   |---|---|
   | `human` | `user`. The text without the `<turn_context>` block, which goes to `meta.turnContext`. Author: human. |
   | `tool_call` (the whole AIMessage) | `assistant`. Its text, then one `tool_call` part per call. Model, provider, provider message id and usage go into `meta`. |
   | `ai` with `lc_json` | `assistant` text, with the same `meta`. |
   | `ai` without `lc_json`, right after the `tool_call` row of the same reply | skipped: its text is already in that message |
   | other `ai` without `lc_json` (heartbeat archive, old imports) | `assistant` text from `content` |
   | `tool_result` | `tool`, with one `tool_result` part: call id, tool name, and status `ok` or `error`. Text blocks become text parts. Each `artifact` file is stored as media and becomes a media part. `data:` URLs are dropped, because they are the same bytes. |
   | `system` marked `agento_system_event` | `system_event`. `eventKind` is the Python kind, else `trigger`. Python's `context_overflow` becomes `error_note`. |
   | `summary`, or a legacy AIMessage starting `[Session summary] ` | `system_event` with `eventKind: summary`. A state snapshot kept in `extra_lc_json` becomes a second text part. |
   | other `system` | `system_event` text |

   - Times are converted from ISO to epoch ms, and messages keep Python's order (`messages.id`).
   - Metadata the Node schema has no place for is dropped: Telegram and Discord ids, `in_reply_to`.
   - **Tool calls that never got a result are left alone:** the model wire already supplies
     "No result was recorded" (`llm/src/wire.ts`).
   - **Sessions:**
     - `purpose` becomes the title; `model_id` becomes `model_override`; the surface comes from
       the channel type;
     - `visibility` maps as `heartbeat` → kind `heartbeat` (visibility `system`), `subagent` →
       kind `subagent` (parent kept), `quick`/`normal` → `chat`;
     - the agent is the Node default agent; the state is `idle`.
   - **Compaction.** The newest summary row becomes `context_state`: summary message, kept-from
     seq (from `kept_from_msg_id`, else the message after the summary), summary text, number of
     compactions. Old rows stay, as in Python.
   - **Turns** are kept. `running` becomes `crashed`; an unknown trigger becomes `human`.
     Python's `session_token_usage` is per session and model, not per turn. It is added to the
     session's last turn as usage, so totals, budgets and the web app's numbers stay right.
   - **Not imported:** `session_events` (a short replay buffer for connected clients) and the
     FTS table (Node keeps its own index).
4. **Legacy `sessions.db`** (`<root>/session_db/sessions.db` if present, as `scripts/import_sessions_db.py`
   did, DAT-111):
   - each session comes from its archive, else from the working copy, through the same envelope
     converter;
   - a session that is already in `engine.db` (imported earlier by that script) is skipped.
5. **The rest of the instance.**
   - **Users and identities:** copied, with ids mapped as in decision 1.
   - **Media rows and files:**
     - row and file are copied, and the media keeps its Python id;
     - an artifact whose bytes match a media row of the same session reuses that media
       (sha256), so nothing is stored twice.
   - **Notifications:** copied. The user is the owner of the origin session, else the default user.
   - **Heartbeat:** unread notes become `heartbeat_notes`, and the state text becomes
     `heartbeat_state`.
   - **P2P contacts:** copied with no public key and `e2e: 0`. The next signed handshake fills
     these in, as for any contact.
   - **Learned model limits:** copied.
   - **Schedules:** only `pending` and `paused` rows are imported. The rest are past runs of
     recurring jobs.
     - The rule is carried as is (Node accepts Python's rules), in timezone `UTC`.
     - The owner is the owner of the job's session. The run-as role is the `operator` default,
       as for configured schedules.
     - The target is the original session if it was imported, else a new session.
     - Pending `[Resume] sleep_wait timed out` rows are skipped: Python itself cannot resume
       them after a restart.
   - **API keys:** the token format and the unsalted sha256 hash are the same, so every key keeps
     working.
   - **A2A:**
     - `a2a_clients` are copied; the hash format is the same.
     - `a2a_client_credentials` become `a2a_credentials`; they are plaintext on both sides.
   - **Paired devices:**
     - the rows are copied; the token hash is the same HMAC;
     - a device keeps working only if the pairing signing secret comes across too. That is a
       secret, so it is handled by config migration (P8-02).
     - Pairing codes are short-lived and are not imported.
6. **Memory.**
   - **The `sqlite` and `jsonl` backends** (`<memory_dir>/memory.db`, `memory.jsonl`) are read
     directly:
     - facts (`fact-…`, task `[explicit-fact] scope:global|private(…)`) become `kind: fact`, and a
       global fact becomes `shared: true`;
     - other records become `kind: history`;
     - both keep `user_id`, `session_id` and the time.
   - **The `rag` backend** (Chroma, which Node cannot read) needs `tools/python-export/export.py`.
     - It is run with the Python instance's own venv. It copies the Chroma folder first, because
       opening it can migrate it, then writes the memory collections (`*_history`, `*_facts`) as
       JSON lines: id, text, metadata.
     - `--memory-export` imports that file. The `[GLOBAL FACT] ` / `[PRIVATE FACT] ` prefixes are
       dropped, and `is_global`/`is_shared` become `shared`.
     - A record without `user_id` goes to the default user.
   - **Embedding.** Records are stored through the Node memory store, so they are embedded with
     the Node instance's embedding model (or kept for keyword search when none is set). Python's
     vectors are not reused: the model may differ, and Node stamps each collection with its model.
   - **Knowledge-base collections are not imported:** the bases are re-indexed from their files
     once config migration (P8-02) has carried their definitions.
7. **Agent key (D-KEY).** Node has one key, `state/agent_key.pem`, and the canonical one is the
   P2P key, because rosters and contacts know its agent id.
   - The importer copies Python's P2P key (`<engine.db dir>/agent_key.pem`, else
     `<root>/state/agent_key.pem`) when the Node instance has no key yet.
   - When Node already has a different key, it is left alone unless `--replace-key` is given.
     The report shows both agent ids.
   - A second, A2A-only Python key is reported, not imported. Agents that registered it would
     need to approve the new key, and their credentials keep working regardless.
8. **Python data it reads, and where.**
   - Paths follow Python's rules: config.yaml values starting with `./` are relative to the
     root. The defaults are those the shipped config.yaml sets.
   - The report lists each file it found or missed. `--engine-db`, `--scheduler-db`,
     `--sessions-db` and `--memory-dir` override the paths.
9. **Workspace files** (`<root>/workspace/**`, except the media folder) are copied into the Node
   workspace. Existing files are never overwritten, and are listed instead. Logs are not
   imported.
10. **Config, `secrets.env`, `mcp_clients.json`, `runtime_overlay.json` and MCP OAuth tokens** are
    P8-02's work.

## Found while building it

- **Legacy system prompts.** A plain SystemMessage in the legacy `sessions.db` is the system
  prompt of the time, not an engine event. It is not imported (it would come back as an event).
- **Memory without vectors.** Memory imported into an instance with no embedding model is stored
  for search by words. The report says so and points to `agento memory reindex`, and `agento
  memory status` shows it too.
- **From a real, long-used instance (2026-12-19).**
  - *Tool results without a call id.* Older Python rows without `lc_json` keep only `tool_name`
    on a tool result. Python wrote the result straight after its call. Such a result answers the
    newest open call, preferring one of the same tool.
  - *Compaction state without `kept_from_msg_id`.* Python wrote this before WP-CMP-02. Python
    then keeps the last N content rows before the summary: N is the summary's `kept_count`, else
    `summarizer.keep_recent_messages` (default 6). It looks only after the previous summary, and
    walks back so the kept part never starts on a tool result. The import does the same
    (`pythonKeptStart`).
  - *Heartbeat history retention.* Python's `heartbeat-history` is never deleted. Node prunes it
    to `heartbeat.archive_days` (default 14) each time it archives a check-in. The start-up sweep
    also archives a check-in Python left unfinished, so the first start could wipe the whole
    imported archive. Now:
    - the report warns how many imported heartbeat messages are older than `archive_days`, and
      says to set `heartbeat.archive_days: 0` before the first start (P8-02 will set this when it
      migrates the config);
    - Python's archive is imported `closed`, like Node's;
    - the sweep leaves `heartbeat-history-python` alone.
  - *Empty files.* A Python file that opened but held nothing is marked in the report.
  - *`quick` sessions.* `quick` sessions (one-shots: `--task`, scheduled runs) become `chat`.
    Node has no hidden one-shot kind, and its own `agento task` makes ordinary chat sessions.
- **No ONNX download.** Python's default embedding (chromadb's ONNX model) downloads a model on
  first use. The export reads the stored text only, so it never needs one.

## Checks (2026-12-18)

- **Tests:**
  - `migrate/test/convert.test.ts`: real LangChain 1.5.6 envelopes made by
    `fixtures/make-envelopes.py` with Python AgentO's venv.
  - `cli/test/migrate.test.ts`: a Python-shaped instance built with Python's DDL. It covers the
    preview, `--apply` and a second run; every section; the API key token still verifying; the
    key cases; the lock; and the legacy `sessions.db` (TST-0750–0753).
- **Live:**
  - A scratch Python AgentO, run read-only from its venv with a free OpenRouter model and
    OpenRouter embeddings, wrote real data:
    - a tool call writing a file;
    - a fact in Chroma;
    - a reminder three days ahead.
  - `export.py` exported the fact. The preview and `--apply` imported 14 messages, the schedule,
    the fact and the file.
  - The Node agent then continued the conversation with the same free model and answered from the
    imported tool calls. `agento task` recalled the fact ("green"). The schedule was pending at
    the same time.
- **Not yet run against a long-used real instance:** that needs the owner's go-ahead, because
  the data is personal.

## Consequences

- A Python user keeps conversations, schedules, keys, paired devices (with the secret), memory
  and agent identity in one command, and can preview it all first.
- Node has no runtime code for `lc_json`. The converter lives only in `@oneagento/migrate`, which
  needs nothing beyond Node's built-in SQLite.
- Some Python data has no Node equivalent and is dropped, listed in the report: per-message
  channel metadata, the session event buffer, compaction fact lists (the facts already went to
  memory) and old scheduler history.
