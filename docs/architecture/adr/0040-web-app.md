# ADR 0040 — The web app is an optional plugin

Date: 2026-12-28 · Status: **Accepted**

## Why

The web app lived in a repository of its own. Whoever installed OneAgento from npm had no web pages, and
nothing tested the app against the server it talks to.

## Decisions

1. **`@oneagento/web` in `plugins/web`.** The app's sources are in `app/`, the plugin that serves them in
   `src/`. An agent without the plugin has no web pages, and another plugin can serve other ones.
2. **The package carries built pages, not their parts.** React and the rest are development dependencies.
   The bundler writes `licenses.json` from what it really used; the release refuses a licence nobody
   looked at and adds those parts to the SBOM. OFL-1.1 is accepted for the fonts.
3. **Served at `/ui/`, with `/` leading there, on the operator listener only.** Files are looked up in a
   list read at the start, so a request never becomes a path. The files are public, because a browser
   cannot sign in before it has them; they hold nothing of the instance.
4. **A strict content policy.** Scripts, fonts and connections come from the agent's own address. The app
   shows text a model wrote, and the browser keeps a token: neither may leak through a picture or a
   script from elsewhere. Pictures by address are shown as links, also where the policy is not set.
5. **One build for both places.** The agent marks the page it serves (`agento-server`), and the app then
   uses its own address. Hosted elsewhere, the mark is empty and the person enters an address, which the
   agent must allow in `server.cors_allow_origins`.

## Consequences

- The app still uses the v1 routes (`server.compat_v1`). They stay until it has moved to `/api/v2`.
- Hosting the pages on a public site means trusting that site with the browser's access (ADR 0041). The documentation
  recommends the plugin, and says so.
