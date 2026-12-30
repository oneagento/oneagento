# syntax=docker/dockerfile:1
# Two images (ADR 0035):
#   docker build -t agento:dev .                    slim: the core, no optional plugins
#   docker build -t agento:dev-full --target full . the core, every optional plugin a server can use, ffmpeg
# The base is pinned by digest; Dependabot proposes the next one.
FROM node:26.15.1-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS base
# tini is process 1: it passes on signals and clears up after commands that leave children behind.
RUN apt-get update && apt-get install -y --no-install-recommends tini && rm -rf /var/lib/apt/lists/*
WORKDIR /app

# What npm needs to know of each package, so that a change to the sources does not install again.
FROM base AS manifests
COPY package.json package-lock.json ./
COPY packages/a2a/package.json packages/a2a/
COPY packages/auth/package.json packages/auth/
COPY packages/memory/package.json packages/memory/
COPY packages/migrate/package.json packages/migrate/
COPY packages/triggers/package.json packages/triggers/
COPY packages/channel-discord/package.json packages/channel-discord/
COPY packages/channel-telegram/package.json packages/channel-telegram/
COPY packages/cli/package.json packages/cli/
COPY packages/config/package.json packages/config/
COPY packages/channels/package.json packages/channels/
COPY packages/client/package.json packages/client/
COPY packages/contracts/package.json packages/contracts/
COPY packages/engine/package.json packages/engine/
COPY packages/kernel/package.json packages/kernel/
COPY packages/llm/package.json packages/llm/
COPY packages/mcp/package.json packages/mcp/
COPY packages/network/package.json packages/network/
COPY packages/p2p/package.json packages/p2p/
COPY packages/server/package.json packages/server/
COPY packages/store/package.json packages/store/
COPY packages/testkit/package.json packages/testkit/
COPY packages/tools-core/package.json packages/tools-core/

FROM manifests AS slim-deps
RUN npm ci --omit=dev --no-audit --no-fund --cache /tmp/npm-cache && rm -rf /tmp/npm-cache

FROM manifests AS full-deps
COPY plugins/bus-redis/package.json plugins/bus-redis/
COPY plugins/network-webrtc/package.json plugins/network-webrtc/
COPY plugins/otel/package.json plugins/otel/
COPY plugins/tools-audio/package.json plugins/tools-audio/
COPY plugins/tools-image/package.json plugins/tools-image/
COPY plugins/tools-imagegen/package.json plugins/tools-imagegen/
COPY plugins/tools-videogen/package.json plugins/tools-videogen/
COPY plugins/triggers-social/package.json plugins/triggers-social/
COPY plugins/tui/package.json plugins/tui/
COPY plugins/web/package.json plugins/web/
RUN npm ci --omit=dev --no-audit --no-fund --cache /tmp/npm-cache && rm -rf /tmp/npm-cache

# The web app's pages, built with tools that stay out of the image.
FROM manifests AS web-pages
COPY plugins/web/package.json plugins/web/
RUN npm ci -w plugins/web --no-audit --no-fund --cache /tmp/npm-cache
# The pages use the sign-in helper of the client package.
COPY packages/client packages/client
COPY plugins/web plugins/web
RUN npm run pages -w @oneagento/web

FROM base AS runtime
ENV NODE_ENV=production \
    AGENTO_MODE=server \
    AGENTO_HOME=/data \
    AGENTO__SERVER__HOST=0.0.0.0
COPY package.json LICENSE ./
COPY packages ./packages
# The release this image is; a build without it says 0.0.0.
ARG VERSION=0.0.0
RUN npm pkg set version="$VERSION" --prefix packages/cli \
 && ln -s /app/packages/cli/bin/agento.mjs /usr/local/bin/agento \
 && mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 14014
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=30s --timeout=3s --start-period=30s --start-interval=1s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.AGENTO__SERVER__PORT||14014)+'/health/live').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
ENTRYPOINT ["tini", "--", "agento"]
CMD ["run"]

FROM runtime AS full
USER root
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*
COPY --from=full-deps /app/node_modules ./node_modules
COPY plugins/bus-redis plugins/bus-redis
COPY plugins/network-webrtc plugins/network-webrtc
COPY plugins/otel plugins/otel
COPY plugins/tools-audio plugins/tools-audio
COPY plugins/tools-image plugins/tools-image
COPY plugins/tools-imagegen plugins/tools-imagegen
COPY plugins/tools-videogen plugins/tools-videogen
COPY plugins/triggers-social plugins/triggers-social
COPY plugins/tui plugins/tui
COPY plugins/web/package.json plugins/web/
COPY plugins/web/src plugins/web/src
COPY --from=web-pages /app/plugins/web/pages plugins/web/pages
USER node

# Last, so that it is what a plain `docker build` makes.
FROM runtime AS slim
COPY --from=slim-deps /app/node_modules ./node_modules
