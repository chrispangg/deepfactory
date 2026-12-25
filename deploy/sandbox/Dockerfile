# Default sandbox image: a Node.js 22 toolchain plus the five built-in agent CLIs.
# Build it with `docker compose up --build`, or without Compose: `bun run sandbox:build`.
#
# When you change this file, raise the tag in DEFAULT_SANDBOX_IMAGE (packages/protocol/src/ports.ts)
# and everywhere sandbox-image.test.ts checks. Runner images built on top are cached by that tag.
FROM node:22-bookworm

ARG CLAUDE_CODE_VERSION=2.1.357
ARG CODEX_VERSION=0.180.0
ARG GEMINI_CLI_VERSION=0.74.1
ARG OPENCODE_VERSION=1.19.6
ARG PI_VERSION=1.11.0

RUN npm install -g \
    "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
    "@openai/codex@${CODEX_VERSION}" \
    "@google/gemini-cli@${GEMINI_CLI_VERSION}" \
    "opencode-ai@${OPENCODE_VERSION}" \
    "@earendil-works/pi-coding-agent@${PI_VERSION}" \
  && rm -rf /root/.npm

RUN useradd --create-home --shell /bin/bash agent \
  && install -d -o agent -g agent /workspace

ENV DISABLE_AUTOUPDATER=1 \
    OPENCODE_DISABLE_AUTOUPDATE=1

# SpecFoundry runs agents as this user. The image itself stays on root so that a runner's
# setupCommands can still install packages.
LABEL specfoundry.user=agent

WORKDIR /workspace
