# ADR 0029 — Converting a Python AgentO configuration (P8-02)

Date: 2026-12-20 · Status: **Accepted**

## Context

ADR 0028 brought a Python instance's data across, but not its configuration. Issue #66 listed what
a long-used instance needs from it:
- the pairing secret (or paired phones stop working);
- `secrets.env`;
- knowledge bases;
- MCP clients and their OAuth sign-ins;
- roles;
- the embedding model;
- `heartbeat.archive_days: 0`.

Spec 02 §4.6 and D-23 planned a one-shot converter, so Node never reads Python's YAML at run time.

Python's configuration lives in more than config.yaml. A survey of the Python code (HEAD f1b176b,
`core/config/config_loader.py`, `runtime_overlay.py`, `secrets_store.py`, `profiles/`) showed that
what Python actually ran on is put together at start-up from five places, in this order:
1. `config.yaml`. Python ignores environment overrides for it.
2. The profile preset (`profile:`), deep-merged *under* config.yaml. The instance's
   `profiles/<name>.yaml` wins over the shipped one.
3. Every string starting with `./` made absolute against the instance folder.
4. `runtime_overlay.json`, holding changes made at run time (the web UI, the agent's
   self-config tools):
   - `field_overrides` each carry a `yaml_baseline`. With `runtime_overlay.reset_on_change`
     (the default), an override is dropped once config.yaml's value has changed since.
   - `list_additions` append items whose id is not already in the list.
5. `mcp_clients.json`: new MCP clients and worker agents, plus shallow per-server overrides.

Secrets are `secret:NAME` references into `secrets.env`, with these quirks:
- That file uses its own dotenv dialect: quotes are stripped, there are no escapes, and `#` is
  kept inside a value.
- A model's literal `api_key` loses to `<PROVIDER>_API_KEY` in the store.
- Seven fixed names resolve without any reference, among them `TELEGRAM_BOT_TOKEN`,
  `AGENTO_ADMIN_TOKEN` and `AGENTO_PAIRING_SIGNING_SECRET`.

## Decisions

1. **Command.** `agento migrate config --from <python root>`, next to `migrate import` rather than
   the spec's `agento config migrate`: both commands read a Python instance once.
   - It previews by default; `--apply` writes.
   - Run it before `migrate import`. The importer reads `identity.default_user_id` and
     `heartbeat.archive_days` from Node's config.
   - The converter is `@oneagento/migrate` (`src/config/`, layer 2, no runtime services). The CLI
     (`packages/cli/src/migrate-config.ts`) checks the result and writes it.
2. **Input is what Python ran on.** The converter repeats Python's merge (above) in
   `pyconfig.ts`:
   - The four shipped profiles are copied verbatim (`py-profiles.ts`), so a missing Python
     checkout does not matter.
   - The profile is written out as plain settings, and `profile:` is not emitted, because Node's
     profiles of the same name differ.
   - Integers too big for a JavaScript number (Telegram chat ids) are kept as strings.
   - Overlay entries Python itself dropped are listed and left out.
3. **Output.**
   - One commented `agento.yaml`, in a fixed section order. Each section's comment names the
     Python keys it came from.
   - `agents/assistant.md` holds Python's system prompt. Every catalog entry points at it with
     `instruction_file`, because Python applied `agent.*` (prompt, max steps, fallback model) to
     every session.
   - Secrets: every name in Python's `secrets.env` except `AGENTO_ADMIN_TOKEN`,
     `AGENTO_AUTH_TOKEN` and `NGROK_AUTHTOKEN`, plus literal secrets found in the YAML. Each goes
     in under a stable name and the YAML gets a `${secret:NAME}` reference, so no value is ever
     in the YAML or the report.
   - Python's admin token becomes `state/admin-token`, so the web and phone apps keep working.
   - `oauth_tokens/<name>.json` becomes a `mcp_oauth` record in the encrypted credential store.
     Node's callback path is the same `/oauth/callback`, so a refresh keeps working, and a
     sign-in from another address registers again.
4. **Reproduce Python, not Node's defaults.** Where they differ, the value Python used is written
   explicitly:
   - temperature 0;
   - the summarizer and embedding positions;
   - server port, host and CORS list;
   - the heartbeat interval, prompt and `archive_days: 0`;
   - `session_scope: per_chat`;
   - `media.link_ttl_seconds: 86400`;
   - retry back-off `[2, 5, 15]`;
   - `mcp.server.name`;
   - absolute `skills_dirs`;
   - `chunker: text` for knowledge bases (Python split everything as plain text);
   - `retention` 0 for notifications and schedules;
   - `a2a.server.name` from `agent.name`.

   Things Python never ran stay off:
   - inbound sources arrive with `notifications.enabled: false`;
   - a Discord bot with no `owner_ids` stays off.
5. **Never weaken a fail-closed default.** The report says what to do instead:
   - no `security.accept_risks` for a bot open to `all`;
   - P2P keeps `require_signed` and refuses plaintext;
   - MCP clients stay untrusted;
   - no `local` authenticator is added.

   The report has three levels:
   - **To do:** an action the owner must take;
   - **Changed or left out;**
   - **For your information.**
6. **Check before writing.** The converted config, prompt and secrets are written to a temporary
   folder and the real app is created on it (`listen: false`, `check()`). The report includes:
   - `config.issues()` other than info;
   - parts that failed or are degraded (a missing key, a posture warning);
   - tool names the agents mention that this build does not have.

   Errors stop `--apply` before anything is written. Node reports errors only for unreadable YAML,
   so this is a guard against a converter bug: no Python input is known to reach it. A Python
   value Node cannot use is a warning, and Node keeps its default.
7. **Existing instance.**
   - `--apply` takes the instance lock, so the agent must be stopped.
   - An `agento.yaml` with more than `apiVersion` and `kind` needs `--force`, and is kept as
     `agento.yaml.bak`.
   - A secret this instance already has with another value is **never** replaced, even with
     `--force`; the report names it. A secret the conversion made up (a webhook's signing secret)
     is kept quietly on a re-run.
   - The admin token is replaced only on a fresh instance or with `--force`.

## Mapping notes (from the survey)

- **Models.**
  - The legacy `model:` block, `summarizer.model` and the inline `memory.rag.embedding` are
    converted as Python's own auto-migration does (CFG-070/071/072).
  - `memory.rag.embedding_model` is an id into `embedding_models.registry`, not a model name.
  - With no registry and no inline block, Python used ONNX. Node has none, so the report says
    memory searches by words until an embedding model is set.
  - Ollama's per-call `num_ctx` has no Node equivalent: set `OLLAMA_CONTEXT_LENGTH` on the server.
- **Agents.**
  - Tool groups are renamed (`GROUPS` in `map-agents.ts`). MCP and worker groups become
    `mcp:<id>` / `worker:<id>`.
  - Python's `include` becomes `always`.
  - Python's `sources`/`permissions` filters have no Node equivalent. They are dropped with a
    warning, and `max_criticality: low` is added when permissions limited the agent.
  - The shipped heartbeat spec is skipped. Node has its own heartbeat agent, and a catalog id
    `heartbeat` would replace it.
- **Auth.**
  - `a2a_jwt` is left out (Node's `/a2a` signs callers in itself).
  - Authenticator `options` are flattened.
  - `api_key` is added when A2A was on, as Python did (CFG-077).
- **Inbound sources.** A webhook gets a generated `INBOUND_<NAME>_SECRET`, because Node requires
  signed webhooks. The report gives the new path `POST /api/v2/hooks/<name>`.

## Checks (2026-12-20)

- Unit tests (`packages/migrate/test/config-convert.test.ts`) cover:
  - dotenv rules, big integers and the overlay merge rules;
  - the profile and paths;
  - the shipped config end to end;
  - a long-used instance (profile, overlay, MCP file, secrets, sign-in);
  - the legacy model block.
- CLI tests (`packages/cli/test/migrate-config.test.ts`) cover:
  - preview, apply, then the app on the result: no errors and the sign-in readable;
  - `--force` with the backup and an existing secret kept;
  - the shipped config checked cleanly, and a folder without config.yaml;
  - an unusable Python value reported.
- Live run on a scratch Python instance with a free OpenRouter model: `migrate config --apply`,
  then `migrate import --apply`, then `agento task`. The agent answered in the form the
  converted system prompt asked for.

## From a real, long-used instance (2026-12-20)

Run with the owner's OK. The Python instance was only read, and its config.yaml and secrets.env
were unchanged afterwards. The Node side was a scratch instance, deleted afterwards. Only
structure, counts and secret *names* were looked at. A leak check confirmed that no value from
secrets.env appeared in the output.

The instance converted with no errors:
- plugins `tools-audio`, `tools-desktop`, `tools-image` and `tui`;
- Ollama chat models and an OpenRouter embedding model;
- one agent;
- two stdio MCP servers, both off;
- Telegram on, with `all`;
- 2 secrets copied.

`agento doctor` on the result agreed with the report. It found three things the converter now
reports:
- **Secrets from the environment.** Python's `SecretsStore.get_secret` reads `os.environ` before
  secrets.env. The admin token and the Telegram token lived only in the owner's environment, so
  the converter saw neither and said nothing. Now:
  - a running bot whose token is not in the file gets a **To do**: Node reads the environment
    too, or use `agento secrets set`;
  - so does a missing admin token: put Python's token in `state/admin-token`.
- **`runtime_config.json`.** The instance still has this full snapshot from before Python's
  August 2026 config redesign (36ab707). Python no longer reads it, so it is left out, and the
  report now says so.
- **`AGENTO_MEDIA_LINK_SECRET`.** Node uses the same name, so copying it keeps media links made by
  Python valid.

A `heartbeat.notify_channel` without the `tg-` prefix is carried over unchanged. Python ignored it
too.

## Consequences

- A Python instance comes across in two commands, configuration first.
- Not converted, each reported where it appears:
  - Google tools' `token_file` (no Google tools in Node yet, #66);
  - `redact_secrets_in_logs`;
  - `max_concurrent_sessions`;
  - `resilience.provider_max_retries` (`request_timeout_seconds` becomes `llm.timeout_seconds`, #91);
  - `agent.version`;
  - the heartbeat's `escalate_to`;
  - the ngrok tunnel.
