# Server Verification Check

Branch: `prototype/server-check`  
Date: 2026-12-30

Checks run from `/workspace` after the factory reconfiguration.

| Check | Command | Result |
| --- | --- | --- |
| Install dependencies | `bun install --frozen-lockfile` | PASS — 540 packages installed |
| Import rules | `bun run imports:check` | PASS — 144 files checked |
| Typecheck | `bun run typecheck` | PASS — 6/6 projects (`root`, `demo`, `site`, `web:typegen`, `web:app`, `web:test`) |
| Docs check | `bun run docs:check` | PASS — 0 errors, 47 MDX pages and 10 `meta.json` files validated |
| Web build | `bun run build:web` | PASS — Next.js static export built, 78 static pages (`apps/web/out`) |

## Browser Screenshot

Browser prerequisites installed with:

```bash
(cd apps/web && bunx playwright install chromium && bunx playwright install-deps chromium)
```

Served the static export locally:

```bash
python3 -m http.server 4173 --bind 127.0.0.1 --directory apps/web/out
```

Captured `docs/prototypes/server-check/home.png` with Playwright Chromium at viewport `1280x800`, `colorScheme: "dark"`, from `http://127.0.0.1:4173/`.

- Title: `DeepFactory — Open Factory Control Plane`
- Viewport: `1280x800`
- Theme: dark (`<html class="dark">`, body background `rgb(10, 10, 10)`)
- Page errors: none
- Output: 1280x800 PNG, 110177 bytes

![DeepFactory home page, dark, 1280x800](home.png)
