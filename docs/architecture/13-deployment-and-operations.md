# 13 — Deployment, distribution, operations

Status: **BUILT** (design; ADRs override it) · Answers decision **N8** (distribution), part of **N1**.

## 1. Instance root

One explicit directory holds everything for an instance:

```
<instance>/                     # --home, AGENTO_HOME; default ./.agento (desktop) or /data (Docker)
  agento.yaml                   # kind: Instance (optional in Docker if env-configured)
  agents/                       # kind: Agent files, prompts (or packs via npm)
  skills/  profiles/  knowledge/
  plugins/                      # instance-installed plugins (node_modules)
  data/agento.db  data/media/   # store, blobs
  state/agent_key.pem  state/admin-token   # boot secrets (0600)
  secrets.env                   # desktop secret store (0600)
  logs/
```

Resolution: `--home` → `AGENTO_HOME` → nearest `./.agento` upward → OS app-data dir
(desktop) / `/data` (server mode). A single-instance lock file prevents two processes on one
root. `agento init` creates the layout; `run` in server mode creates missing pieces itself
(admin token, key) without interactive prompts.

## 2. npm distribution

- Package `agento` (bin `agento`), scope `@oneagento/*` for plugins (names reserved in Phase 0 —
  N8). `engines.node >=22`.
- `npx agento init && npx agento` for a first run; `npm i -g agento` for daily use.
- Optional plugins: `agento plugin add @oneagento/network-webrtc` etc. Missing plugin referenced
  by config → diagnostic with this command.
- Optional single-executable build (Node SEA) for the core distribution (stretch).

## 3. Docker

- Images: `agento:<ver>` (slim: core + server + telegram/discord + keyword memory) and
  `agento:<ver>-full` (+ local embeddings, image/OCR, video-gen with ffmpeg, webrtc, social).
  Multi-arch (amd64, arm64).
- Multi-stage build on `node:26-slim`, non-root user, `VOLUME /data`,
  `EXPOSE 14014` (operator) / `14015` (public, optional), `HEALTHCHECK` on `/health/live`,
  `STOPSIGNAL SIGTERM`, shutdown budget 8 s (< Docker's 10 s).
- Configuration: mounted `/data/agento.yaml` and/or `AGENTO__*` env; secrets via `*_FILE`;
  agent packs via mounted dir or `AGENTO_AGENT_PACKS=@acme/support-bot@1` installed at
  build time (`FROM agento` + `RUN agento plugin add …`).
- Compose setups in `deploy/`: `ollama` (personal), `website` (public chatbot behind Caddy), `postgres`
  (server bot). CI starts all three (`npm run release:compose-smoke`).

## 4. Observability

- pino JSON logs (UTC, correlation ids: request, session, turn), pretty in desktop mode;
  `logging:` config parsed (levels per subsystem, file rotation, retention).
- `/health/live`, `/health/ready`, `/health` (Diagnostics detail), `/metrics` (Prometheus, for
  `diagnostics:read`) and OpenTelemetry export through `@oneagento/otel` (GenAI semantic conventions for
  model/tool spans). Targets and alert rules: [16](16-service-targets.md); ADR 0032.
- Debug capture (`agent.debug`) writes redacted request/response dumps; off by default.

## 5. Scale-out

Built in P8-03 (ADR 0030): Postgres store, Redis bus + limiter + locks (`@oneagento/bus-redis`),
session leases for actor ownership, and singletons (heartbeat, housekeeping, polled sources, chat
bots) on the locks. Several replicas need one Postgres and, for live events across them, Redis.
Some state is still per replica. S3 blobs are still to come; until then,
replicas need a shared media directory.

## 6. CI/CD (Phase 0)

Lint (eslint, typescript-eslint strict), typecheck, unit + contract tests (Vitest), architecture fitness (dependency-cruiser layer rules, package size budgets),
build npm packages and Docker images, SBOM.
A release starts from a tag, with provenance (ADR 0036, `docs/RELEASING.md`).
