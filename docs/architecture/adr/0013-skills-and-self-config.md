# ADR 0013 — Skills and self-configuration (P5-06)

Date: 2026-12-05 · Status: **Accepted** (within the freedom granted in ADR 0001)

## Skills

1. **Format**: a skill is a folder with `SKILL.md` (Anthropic Agent Skills): YAML frontmatter
   `name`, `description`, optional `allowed-tools`, `agents` (which agents it is for) and
   `enabled`, then the instructions. Frontmatter that is not valid YAML is read line by line as
   `key: value`, as Python did (TFW-151). Other files in the folder (`.md .txt .sh .py .yaml .yml
   .json`, not hidden) are its documents, read when asked so edits show at once (TFW-152).
2. **Where**: `skills.skills_dirs` (default `skills`, `.agents/skills`), relative to the instance
   folder (D-SKILLS-ROOT; Python used the process's working folder). Folders in order; the first
   skill of a name wins; disabled ones are skipped (TFW-150). The folders are watched: a new or
   edited skill applies to the next model call; a config change rescans.
3. **Use**: `load_skill(name | name/document)` (read-only, low), offered while any skill exists.
   A turn stage (order 200, after compaction) puts the catalog (only when `load_skill` is offered)
   and the `always_inject` skills at the end of the system prompt, and expands `s/<name>` in user
   messages (`prompt_skill_trigger`). Both change only what the model is sent; the stored
   conversation keeps what was typed (Python stored the expanded text). Per agent: the agent's
   `skills` list (default all) and the skill's own `agents`.

## Self-configuration

4. **Four tools** as in Python (TCAT-110..113): `set_position_model`, `add_model_reference`,
   `toggle_tool`, `add_mcp_client_live`. They change settings through the same ConfigService an
   operator uses, as actor `agent`, so the per-setting rule decides: `positions`, `models`,
   `providers` and now `mcp.clients` are `agent_with_approval`; everything else stays
   operator-only (the agent cannot switch self-config on for itself, change `mcp.env_mode`, add
   providers or keys). Locks (`config_locked`) apply as for anyone.
5. **Every change asks a person first** (the web app's "each asks first"), unless the operator
   listed the tool in `skills.self_config_always_allow`; reaching the tool either way counts as
   approved. Python ran `set_position_model` and `add_model_reference` without asking.
   `add_model_reference` only registers models of providers that already exist (providers hold
   the keys); Python's form (provider type, base URL, key variable) is not offered to the agent.
   `add_mcp_client_live` adds the server to config, and the MCP manager connects it (tools from
   the next turn); the approver sees the exact command or URL.
6. **Where offered**: while `skills.self_config_enabled`, or in one conversation through v1
   `POST /engine/sessions/{id}/tools/self-config` (the web app's "add self-config tools";
   remembered until restart). For that, a tool's `when` now also receives the conversation id.
