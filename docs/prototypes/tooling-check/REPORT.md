# DeepFactory Cloud Agent Sandbox Tooling Check

Date: 2026-05-20 (sandbox run `run-ac97f15e`)
Branch: `prototype/tooling-check`
Working directory: `/workspace`

## Summary

All requested checks passed. No application source files were modified. Only `docs/prototypes/tooling-check/` was added to the repository.

| Step | Command | Exit code | Result |
| --- | --- | --- | --- |
| 1. Bun availability/install | `command -v bun` (missing) -> `npm install -g bun@1.5.0`; `bun --version` | 0 | Pass — Bun `1.5.0` installed at `/usr/local/bin/bun` |
| 2. Dependency install | `bun install --frozen-lockfile` | 0 | Pass — 540 packages installed |
| 3. Import check | `bun run imports:check` | 0 | Pass — 144 files |
| 3. Typecheck | `bun run typecheck` | 0 | Pass — root, demo, site, web:typegen, web:app, web:test |
| 4. Web build | `bun run build:web` | 0 | Pass — 78 static pages generated to `apps/web/out` |
| 5. Browser install | `npm install playwright-core@1.66.1 @sparticuz/chromium` (in `/tmp/browser`) | 0 | Pass — `playwright-core@1.66.1`, `@sparticuz/chromium@158.0.1` |
| 5. Chromium shared libs | `apt-get update` / `apt-get install -y --no-install-recommends ...` | 0 / 0 | Pass — all listed libraries installed |
| 6. Static server + screenshot | `node /tmp/static-server.mjs` + `node /tmp/screenshot.mjs` with Playwright (`@sparticuz/chromium` `executablePath()`) | 0 | Pass — HTTP 200, 1280x800 PNG captured |

## Command Evidence

### Step 1 — Bun

```text
$ command -v bun
(no output; exit 1 — Bun not preinstalled)

$ npm install -g bun@1.5.0
added 2 packages in 2s

$ bun --version
1.5.0
```

Related environment: Node.js `v22.23.3`, npm `10.9.9`.

### Step 2 — `bun install --frozen-lockfile`

Exit code: `0`

```text
bun install v1.5.0 (9749a871a)

+ @types/bun@1.5.0
+ typescript@5.9.3

540 packages installed [1108.00ms]
```

### Step 3 — `bun run imports:check`

Exit code: `0`

```text
$ bun run --cwd apps/web imports:check
$ node scripts/check-imports.mjs
Import check passed (144 files).
```

### Step 3 — `bun run typecheck`

Exit code: `0`

```text
$ bun scripts/typecheck.ts
✓ root (16.49s)
✓ demo (5.15s)
✓ site (7.84s)
✓ web:typegen (0.61s)
✓ web:app (15.38s)
✓ web:test (10.97s)
```

### Step 4 — `bun run build:web`

Exit code: `0`

```text
$ bun run --cwd apps/web build
$ next build
▲ Next.js 16.5.3 (Turbopack)
...
✓ Compiled successfully in 10.2s
✓ Generating static pages using 1 worker (78/78) in 1970ms
...
○  (Static)  prerendered as static content
●  (SSG)     prerendered as static HTML (uses generateStaticParams)
```

Output directory: `/workspace/apps/web/out` (contains `index.html`, routes, `_next`, etc.).

### Step 5 — Headless browser setup

Browser tooling installed outside the repo in `/tmp/browser`:

```text
added 3 packages, and audited 4 packages in 2s
found 0 vulnerabilities

browser@1.0.0 /tmp/browser
+-- @sparticuz/chromium@158.0.1
`-- playwright-core@1.66.1
```

Chromium shared library installation:

- `apt-get update` — exit code `0`
- `apt-get install -y --no-install-recommends libnspr4 libnss3 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 libasound2 libpango-1.0-0 libcairo2 libx11-6 libxcb1 libxext6 libxi6 libxtst6` — exit code `0`

### Step 6 — Serve static export and capture screenshot

Static server: `/tmp/static-server.mjs`, serving `/workspace/apps/web/out` on `127.0.0.1:4325`.
Screenshot script: `/tmp/screenshot.mjs`, using `playwright-core` with `@sparticuz/chromium`'s `executablePath()`, viewport `1280x800`, `colorScheme: 'dark'`.

Exit code: `0`

```text
static server listening on http://127.0.0.1:4325
HTTP=200
executablePath: /tmp/chromium
status: 200
title: DeepFactory — Open Factory Control Plane
url: http://127.0.0.1:4325/
bodyTextLength: 2221
screenshot: /workspace/docs/prototypes/tooling-check/home.png
```

## Screenshot

- Path: `/workspace/docs/prototypes/tooling-check/home.png`
- Format: PNG, `1280 x 800`, 8-bit/color RGB, non-interlaced
- File size: `135139` bytes (~132 KiB)
- Raw URL: `https://github.com/Chrispangg/deepfactory/blob/prototype/tooling-check/docs/prototypes/tooling-check/home.png?raw=true`

## Failures

None.
