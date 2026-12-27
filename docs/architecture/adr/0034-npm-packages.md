# ADR 0034 — npm packages: compiled, one per workspace package, released together

Date: 2026-12-25 · Status: **Accepted** (recommended option, owner's standing go-ahead); the names on npm are open (#114) · Spec 17 ISS-090

## Context

In the repository every package runs from its TypeScript sources. Node does not strip types inside
`node_modules`, so what is installed from npm has to be JavaScript.

## Decision

- **`npm run release:build`** (`tools/release/build.mjs`) compiles `packages/*` and `plugins/*` with `tsc`, with type
  declarations, and writes each package with a manifest of its own into `dist/`. The manifests in the workspace stay as
  they are, so development still needs no build.
- **One npm package for each workspace package**, not one bundle: plugins import `@oneagento/kernel`, `@oneagento/engine` and
  others, and their authors need the types. `@oneagento/cli` is published as the command package. The testkit is not published.
- **All packages have one version and depend on each other by that exact version.** `agento plugin add` installs this
  project's own plugins in the version of the running release. After an upgrade, a plugin left behind is shown by
  `agento doctor`, and `agento plugin add` updates it.
- **The names are settings of the build** (`--name`, `--scope`), because `agento` is taken on npm (#114).
- **Nothing can be published by accident:** without `--publishable` every manifest says `"private": true`, and
  `--publishable` refuses to run without a LICENSE file and a version.
- **`npm run release:smoke`** (`tools/release/smoke.mjs`) installs the build from a registry on this machine
  (`npm install -g`), with an empty home folder, and uses it: version, `init`, `validate`, a running agent that
  answers, a clean stop, every optional plugin through `agento plugin add`, and a plugin that compiles against the
  published types. CI runs it on the oldest and the newest supported Node.

## Consequences

- `layer-check` refuses an npm package that is imported and not declared. Such an import works in the workspace, where
  all packages share their modules, and fails once installed.
- A plugin in `<instance>/plugins` brings its own copies of the core packages it uses. Services are found by name
  (ADR 0020), so this works; it costs disk space.
