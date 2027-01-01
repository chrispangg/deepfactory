---
name: sandbox-tooling
description: Set up Bun, project dependencies, full verification, and a headless browser in a fresh DeepFactory sandbox.
---
# Sandbox Tooling

Your sandbox starts as a fresh clone in `/workspace` with no `node_modules`. You can and should
install dependencies and run the repository's real checks — do not stop at syntax checks or
hand-written mockups because tooling looks missing.

## Bun and project dependencies

- The default Docker sandbox image (`deepfactory-agents:3` and later) includes Bun. If
  `command -v bun` fails (for example on a ComputeSDK starter template), install it yourself:
  `npm install -g bun@1.5.0` (or under `/tmp`).
- From the repository root, install dependencies with `bun install --frozen-lockfile`.
- `node_modules/`, `.next/`, and build output are gitignored and excluded from workspace snapshots.
  Keep scratch scripts, extra tools, and downloads under `/tmp`, never inside the repository, and
  never commit `node_modules` or build artifacts.

## Verification

Follow the repository's own instructions (`AGENTS.md`, `.cursor/skills/verify/SKILL.md`) and run its
real checks before finishing — for DeepFactory that is `bun run typecheck`, targeted `bun test`,
`bun run build:web`, `bun run build:cli`, `bun run docs:check`, `bun run imports:check`, and the full
`bun run verify` gate when time allows. Report exact commands and pass/fail output. Never claim a
check passed unless you ran it.

**Cloud/ComputeSDK sandboxes:** these have no Docker daemon or PostgreSQL service suites. Run all
other checks and explicitly report which Docker/PostgreSQL suites were skipped so CI covers them.
Do not hide skipped suites or claim the whole suite ran.

## Real browser screenshots

Do not replace real screenshots with SVG/HTML mockups when a browser can be installed.

- **Default Docker image:** Playwright 1.66.1 and its headless Chromium are already cached at
  `PLAYWRIGHT_BROWSERS_PATH=/ms-playwright`. Build the app, serve the static output locally, and use
  `playwright-core` / `@playwright/test` to capture PNGs (and a short GIF or video when useful).
- **ComputeSDK or a custom image without a browser:** install Playwright and a self-contained
  Chromium under `/tmp` (never in the repository), plus its system libraries:

  ```bash
  mkdir -p /tmp/browser && cd /tmp/browser
  npm init -y >/dev/null && npm install playwright-core@1.66.1 @sparticuz/chromium
  apt-get update && apt-get install -y --no-install-recommends \
    libnspr4 libnss3 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 libxkbcommon0 \
    libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 libasound2 libpango-1.0-0 \
    libcairo2 libx11-6 libxcb1 libxext6 libxi6 libxtst6
  ```

  Launch it with `@sparticuz/chromium`'s `executablePath()` helper from `playwright-core`.
- Serve built static output on `127.0.0.1` with a small Bun/Node script and capture real
  before/after screenshots (light and dark mode when the UI supports both). Only fall back to
  clearly-labelled mockups if browser installation genuinely fails, and say why in the PR body.
