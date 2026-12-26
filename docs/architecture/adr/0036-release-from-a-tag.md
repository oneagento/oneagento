# ADR 0036 — A release starts from a tag, and npm comes late

Date: 2026-12-25 · Status: **Accepted** (recommended option, owner's standing go-ahead); prepared, not run yet · #78

## Decision

- **Pushing a tag `v1.2.3` starts `.github/workflows/release.yml`.** The tag is the version; the manifests in the repository
  stay at 0.0.0. `docs/RELEASING.md` has the steps.
- **It is off** until the repository variable `RELEASE_ENABLED` is `true`. `tools/release/plan.mjs` then names everything that
  is missing: LICENSE, a public repository, the names on npm, the text in the changelog, a tag on `main`.
- **Order: what can be undone first.** All checks and the npm build; the images, each built and used on a machine of its own
  kind and pushed without a name; npm; then the image names and the release page. A failure before npm leaves nothing that
  anyone could install.
- **Pushing images and publishing to npm wait for an approval** (GitHub environment `release`).
- **`tools/release/publish.mjs`** publishes dependencies first and the command last. It skips what is there with the same
  content, so a broken run is started again, and stops before the first package when a version is there with other content.
- **Provenance** for npm packages (signed by GitHub's identity) and for images, which carry an SBOM too.
- **Trial versions** (`v1.0.0-rc.1`) go to the npm tag `next` and get no `latest` image.
- **Only GitHub's own actions**, at exact commits, without caches. Docker is used through its command line.

## Why not changesets, or a release bot

All packages share one version, and one person releases. A tag and one changelog are enough.

## Consequences

- npm trusts a workflow only for packages that exist, so the first release needs a token. After it, the token goes.
- A fix for an older line (1.0.5 after 1.1.0) would take the names `latest` with it. The workflow does not handle this yet.
- The parts were tried on 2026-12-25 without publishing: the renamed build installed and used, the publish order and a run
  that breaks off against a stand-in registry (also in the tests), and the image steps against a local registry. The workflow
  as a whole first runs with a trial version.
