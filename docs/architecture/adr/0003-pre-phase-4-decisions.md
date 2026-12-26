# ADR 0003 — Decisions from the pre-Phase-4 issue sweep

Date: 2026-11-19 · Status: **Accepted** (within the freedom granted in ADR 0001)

## Context

Before Phase 4 every open concern was filed as a GitHub issue and resolved (owner rule,
2026-11-19). Some issues were questions the specs left open; the answers are recorded here.

## Decisions

1. **No `identity.single_user_mode`** (issue #4, spec 12 Q-01). The key was accepted but
   nothing read it. Each authenticator says which user a caller is; a caller it does not name
   (the admin token, `local`, a device paired without a user) is the owner
   (`identity.default_user_id`); devices paired for a user, API keys, JWTs, visitors and chat
   senders are their own users unless linked. So a personal instance behaves as single-user
   and a public one never folds strangers into the owner, without a switch that could be set
   wrong. The key is removed; an old config that sets it gets the usual unknown-key notice.
2. **Agent specs are snake_case in config, like everything else** (issue #7). Keys in
   `agents.catalog` are accepted in snake_case (`max_criticality`, `untrusted_tools`,
   `max_steps`, `escalate_to`, …) and, for existing files, camelCase; inside the code specs
   stay camelCase. A key the spec does not know is reported and the agent is **not loaded**
   until it is fixed: a typo used to be dropped silently (`budget.max_steps` was ignored),
   which could leave an agent less restricted than written. Roles pinned to an agent that is
   not loaded are refused (fail closed).
3. **No separate config handle on PluginContext** (issue #24). Plugins read live config the
   way the built-in features do, `ctx.services.get(CONFIG)` (a ConfigService: snapshot, get,
   subscribe, patch with the plugin as actor). A second handle on the kernel's context would
   make the kernel depend on the config package, which the layer rule forbids (both are
   layer 1, and only `config > kernel` is allowed). Plugin schema sections and cross-reference
   rules are registered through the Feature's `schema(registry)` hook, as before.
4. **Config format migrations** (issue #24): `apiVersion` is checked on load; a known older
   format is migrated in memory (with an info notice), an unknown one is an error. There are
   no older Node formats yet; converting Python configs is the Phase 8 importer's job, not a
   migration.
5. **MCP connections stay process-wide until Phase 6** (issue #22, spec 06 Q-5, D-07).
   One connection per configured server serves every conversation, as in Python. Per-user
   or per-session connections only matter once each user can sign in to an MCP server with
   their own account, and that needs the per-user identities Phase 6 brings; built now it
   would have no caller. Tracked in Phase 6 (issue #27). Until then a server signed in with
   OAuth acts as the operator's account for everyone allowed to use its tools, so roles that
   should not act as the operator must not be given those tools (posture rules and role
   tool limits already cover this).
6. **MCP policy packs are glob rules, chosen per server** (issue #22). Built-in packs
   (`filesystem`, `fetch`, `git`, `github`) and an instance's own (`mcp.policy_packs`) are
   picked with `mcp.clients[].policy_pack`; precedence is annotations < pack < per-tool
   `tools`. They are not applied by guessing at run time: `agento mcp import` (and the
   import API) sets the pack for a server it recognises, which the operator can see and
   change. Packs live in config rather than a `policy-packs/` folder so they validate,
   show in `config show --source` and can be split out with `include:`.
7. **MCP prompts are not offered to the model by default** (issue #22). MCP means prompts to
   be picked by a person; `expose_prompts: true` offers them as tools. Resources are offered
   (`expose_resources`, default on) as read-only tools.
8. **No `engine.auth_token`** (issue #33, spec 10 CH-092). In Python it was an extra shared
   secret on the v1 socket, from before the authenticator chain. Here every socket already
   needs a principal from the chain (admin token, API key, device token, visitor, …), so a
   second shared secret would only be another credential to leak and rotate. A Python
   config that sets it is reported by the Phase 8 importer, which suggests an API key.
9. **Turn middleware moves to Phase 4** (issue #33, architecture 01 `pipeline(middleware)`).
   The loop's stages are fixed today. Context management is the first stage that needs a
   pluggable pipeline, so the two are built together (issue #25).
