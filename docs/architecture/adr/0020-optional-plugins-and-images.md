# ADR 0020 — Optional plugins, images for vision models, and the image tools (P7-00, P7-01)

Date: 2026-12-17 · Status: **Accepted** (follows N12 and architecture 02 §2, 13 §2–3)

## Context

Phase 7 adds capabilities that not every instance wants: image, audio and video tools, the
desktop tools, social triggers, the TUI and WebRTC. Decision N12 says they are optional
plugins and the desktop tools are never in a Docker image. The exit gate G7 asks that each
plugin installs and uninstalls cleanly and that the slim image is unaffected.

Before this ADR:
- The `plugins:` config key existed, but nothing read it.
- `agento plugin add` (architecture 02 §2, 13 §2) did not exist.
- Images never reached the model. `MediaPart.inline` ("the model must see the bytes") was
  defined, but the prompt renderer turned every image into a text line. This was the first item
  carried to Phase 7 (#28).

## Decisions

### Plugins (P7-00, added to the plan: the gate needs it before any plugin)

1. **Optional plugins live in `plugins/`**, as workspace packages named `@oneagento/*`.
   - No core package may depend on one; the layer check enforces this and the import rules.
   - The slim Dockerfile must not mention them, and the layer check enforces that too.
   - A plugin may use any core package except the CLI and testkit.

2. **A plugin package exports `agentoFeature(context)`.** It returns the same `Feature`
   (config sections plus kernel plugin) as the built-in packages. `context` holds the instance
   folder and the run mode.

3. **`plugins:` in agento.yaml turns a plugin on.** It takes names or `{name, critical}`.
   - Plugins are loaded before config is built, so their sections validate like core ones.
   - Each name is looked up in this order:
     1. a path, relative to the instance folder;
     2. `<instance>/plugins/node_modules`;
     3. this build (workspace or bundled packages).
   - A plugin that is missing, or that exports no `agentoFeature`, becomes a failed
     `plugin:<name>` diagnostic with the install command; the rest start.
   - A missing `critical` plugin makes the instance not ready and the start fatal.

4. **`agento plugin add <name|path>`, `remove <name>`, `list`.**
   - `add` uses what the build already has. Otherwise it runs
     `npm install --save <spec>` inside `<instance>/plugins`, which has its own package.json, so
     nothing else is touched.
   - `add` then loads the package. If it is not a plugin, it is uninstalled again and not
     listed.
   - `remove` takes the name off `plugins:`, and uninstalls the package if `add` installed it.
   - Both edit agento.yaml with the YAML document API, so comments stay. Both refuse while the
     instance is running, because plugins load at start.

5. **Known optional sections are reserved** (`SchemaRegistry.reserve`). Settings for a plugin
   that is not loaded are reported as "settings for the plugin X, which is not loaded" with the
   add command, not as a typo. Removing a plugin keeps its settings.

6. **Service tokens are keyed by name** (`Symbol.for('agento.service:<name>')`). A plugin
   installed with its own copy of an `@oneagento/*` package then still finds the host's services.
   A test checks that token names are unique. Shipping plugins outside the workspace
   (peerDependencies, versions) is part of the Phase 8 release work.

7. **The slim image is unaffected.** The lockfile now lists the plugin workspaces.
   `npm ci --omit=dev` with only `packages/*` present still succeeds; it was run in a scratch
   copy and installed 140 packages, with no tesseract.js and no plugin.

### Images reach vision models (#28, architecture 04 §2)

8. **What a vision model is shown:**
   - images a person sent;
   - images a tool marks `inline` (read_image).
   Only the newest `llm.max_images` (default 4) are sent as pixels. Older ones keep their
   `[attachment …]` line, so a long conversation does not resend every picture. A file no longer
   stored also stays a line.

9. **Whether a model can see images:** `models[].vision`, or when that is unset, a guess from
   the model name (gpt-4o/4.1/5, Claude, Gemini, Gemma 3+, Llama 4, `-vl`, LLaVA, Pixtral …).
   Text-only models are never sent pixels, and their media is never loaded.

10. **A tool's image follows the tool result** as its own user-role message tagged
    `<engine-event kind="tool_images">`. Most providers take only text in a tool result. The
    OpenAI-compatible adapter would serialise the bytes as JSON text.

11. **`MediaPart.deliver: false`** marks an image as meant for the model only. Chats do not send
    it to the person (read_image of a file they already have).

### The image tools (`@oneagento/tools-image`, spec 07 §4.3)

12. **Tools:** `read_image`, `save_image`, `extract_text`. `screenshot` belongs to the desktop
    plugin (P7-05).
    - Input is a workspace path, an http(s) URL, or an attachment id (`med_…`). Only the
      conversation owner's attachments can be read; another owner's look absent.
    - URLs go through the egress guard. Downloads are capped and read at most one byte past the
      cap. The error texts match TCAT-060/061.

13. **One jail (spec 07 D2, D22).** Paths use the workspace jail of the file tools, through a new
    `WORKSPACE` service from tools-core. The shared download and type helpers live in
    tools-core (`media-io.ts`) for the audio and video plugins too.

14. **Untrusted callers read no host files.** `read_image` and `extract_text` are read-only and
    low-risk, so a public read-only agent gets them. For untrusted callers they take URLs and
    the caller's own attachments, never paths. `save_image` writes, so untrusted callers are
    never offered it.

15. **Deviations from Python:**
    - `save_image` asks before replacing an existing file, as `copy_file` does. Python
      overwrote silently.
    - `extract_text` returns the text as untrusted data. Anyone may have made the image.
    - The read_image artifact carries no base64: the image is stored once in the media store
      and the gateway loads it.

16. **OCR uses tesseract.js** (Tesseract as WebAssembly: no system binary).
    - The English data comes from the `@tesseract.js-data/eng` package, with caching off. So
      nothing is downloaded at run time and nothing is written to the working folder.
    - Another language needs `@tesseract.js-data/<code>` installed next to the plugin; the
      error names the package.
    - One worker, started on first use and stopped with the plugin.

## Consequences

- G7's "installs/uninstalls cleanly" is tested: add/list/remove, a failed install, a package that
  is not a plugin, a missing or critical plugin, and the image tools present only when listed.
- `agento doctor` (check only) does not start plugins, so it shows a loaded optional plugin
  only when it failed. `agento run` shows `plugin:<name>` like any other component.
- Distribution outside the monorepo (npm publish, version checks between a plugin and the host)
  is Phase 8 and needs the owner's npm decision.
