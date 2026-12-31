# syntax=docker/dockerfile:1.7

# Stage 1: Official static Docker CLI for spawning sibling or remote sandbox containers
FROM docker:28-cli AS docker-cli

# Stage 2: Install workspace dependencies with Bun
FROM oven/bun:1-debian AS deps
WORKDIR /app

COPY package.json bun.lock tsconfig.json ./
COPY apps/cli/package.json ./apps/cli/package.json
COPY apps/web/package.json ./apps/web/package.json
COPY packages/adapter-azure/package.json ./packages/adapter-azure/package.json
COPY packages/adapter-harness-claude/package.json ./packages/adapter-harness-claude/package.json
COPY packages/adapter-harness-codex/package.json ./packages/adapter-harness-codex/package.json
COPY packages/adapter-harness-mock/package.json ./packages/adapter-harness-mock/package.json
COPY packages/adapter-sandbox-docker/package.json ./packages/adapter-sandbox-docker/package.json
COPY packages/adapter-sandbox-computesdk/package.json ./packages/adapter-sandbox-computesdk/package.json
COPY packages/adapter-secrets-env/package.json ./packages/adapter-secrets-env/package.json
COPY packages/adapter-store-drizzle/package.json ./packages/adapter-store-drizzle/package.json
COPY packages/core/package.json ./packages/core/package.json
COPY packages/protocol/package.json ./packages/protocol/package.json
COPY packages/spec/package.json ./packages/spec/package.json

# Later stages copy only the root node_modules. Bun's default isolated linker would leave
# workspace dependencies in apps/*/node_modules and packages/*/node_modules.
RUN bun install --frozen-lockfile --linker=hoisted

# Stage 3: Build the Next.js 16 static export (requires Node.js 22+)
FROM node:22-bookworm-slim AS web-builder
WORKDIR /app

COPY --from=deps /app/package.json /app/tsconfig.json ./
COPY --from=deps /app/node_modules ./node_modules
COPY apps/web ./apps/web

ENV NEXT_TELEMETRY_DISABLED=1
RUN cd /app/apps/web && /app/node_modules/.bin/next build

# Stage 4: Lean production runtime image (Control Plane API + Next.js static export + CLI + Docker client)
FROM oven/bun:1-debian AS runtime
WORKDIR /app

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl git tar \
  && rm -rf /var/lib/apt/lists/*

COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker-cli /usr/local/libexec/docker/cli-plugins/docker-buildx /usr/local/libexec/docker/cli-plugins/docker-buildx

COPY LICENSE THIRD_PARTY_NOTICES.md ./
COPY --from=deps /app/package.json /app/bun.lock /app/tsconfig.json ./
COPY --from=deps /app/node_modules ./node_modules
COPY packages ./packages
COPY apps/cli ./apps/cli
# Bundled agent skills imported as text by apps/cli/src/skill-content.ts (resolved at runtime).
COPY .agents ./.agents
# The CLI prints chats with the web app's own code.
COPY apps/web/package.json ./apps/web/package.json
COPY apps/web/src ./apps/web/src
COPY --from=web-builder /app/apps/web/out ./apps/web/out
COPY factory ./factory
COPY examples ./examples
COPY deploy/docker/entrypoint.sh /app/deploy/docker/entrypoint.sh

RUN chmod +x /app/deploy/docker/entrypoint.sh \
  && chmod +x /app/apps/cli/src/index.ts \
  && ln -s /app/apps/cli/src/index.ts /usr/local/bin/deepfactory \
  && mkdir -p /data/artifacts /data/repo-cache

RUN ln -s deepfactory /usr/local/bin/specfoundry

# Settings work under both names, and the new one wins. These defaults stay under the old one, so that
# they never beat a value from someone's own Compose file.
ENV NODE_ENV=production \
    SPECFOUNDRY_HOST=0.0.0.0 \
    SPECFOUNDRY_PORT=4310 \
    SPECFOUNDRY_FACTORY_DIR=/factory \
    SPECFOUNDRY_RUNTIME=/app/examples/runtime.docker-compose.yaml

EXPOSE 4310

HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=5 \
  CMD curl -fsS "http://127.0.0.1:${DEEPFACTORY_PORT:-${SPECFOUNDRY_PORT:-4310}}/api/health" || exit 1

ENTRYPOINT ["/app/deploy/docker/entrypoint.sh"]
