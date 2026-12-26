# ADR 0035 — Docker images: slim and full, pinned, and used in CI

Date: 2026-12-25 · Status: **Accepted** (recommended option, owner's standing go-ahead) · Spec 17 ISS-116

## Decision

- **Two images from one Dockerfile.** `slim` is the core and what a plain `docker build` makes. `full` adds every optional
  plugin a server can use, and ffmpeg. The desktop tools are in neither (ADR 0020). `layer-check` holds both to this.
- **The base image has its exact version and digest.** Dependabot proposes the next one. The base is Node 26, the current
  long-term version.
- **tini is process 1.** The agent runs commands, and commands leave children behind; Node does not clear them up.
- **`agento` is on the path**, so `docker exec <container> agento doctor` works.
- **The images run the TypeScript sources with the locked dependencies**, not the npm packages of ADR 0034: those
  leave the versions of their dependencies open, an image should not.
- **CI builds both and uses them** (`npm run release:docker-smoke`) with a read-only system, no capabilities and no new
  privileges: health, an answer, a second container on the same data, a folder it may not write to, a kill, a stop.
  `deploy/compose.yaml` has the same settings.

## The instance lock (#115)

A process id says nothing between containers: every agent there has the same one, so two containers ran on one SQLite
database. The running process now also holds an operating system lock (an exclusive transaction on the empty SQLite file
`state/instance.flock`). It counts for all containers on one machine and ends with the process. The process id in
`state/instance.lock` says who it is, and decides alone where the file system has no locks. Two machines that share a
folder over the network are not covered by it; copies that share the work use Postgres and Redis (ADR 0030).

## Open

Publishing, for amd64 and arm64, with SBOM and provenance, comes with the release. CI tests amd64; arm64 was
tested by hand on 2026-12-25.
