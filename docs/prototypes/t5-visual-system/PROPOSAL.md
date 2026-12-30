# T5 — Visual System & Density Pass (Prototype Proposal)

> **Status:** Exploratory prototype on `prototype/t5-visual-system` (draft PR, not for merge).
> **Evidence:** The images below are **hand-built SVG/PNG mockups**, not browser screenshots. They were generated because the sandbox cannot install `node_modules` or run Next.js/Chromium safely (see [Verification](#verification)). Values marked "before" mirror the current source; values marked "after" mirror `apps/web/src/app/design-tokens.css` and the prototype edits on this branch.

## TL;DR

The Control Plane already has a strong, recognisable palette (paper/ink + signal red) and a deliberate three-family type stack (Jersey 15 / IBM Plex Mono / Geist). The problem is **not the brand** — it is the absence of a shared working scale. Screens are built from arbitrary `text-[10px]`–`text-[32px]` sizes, 6px radii applied uniformly to cards, inputs, buttons and chips, and page rhythm that varies from `space-y-6` to `space-y-10` and `p-4` to `xl:px-10 xl:py-8` depending on the route.

This proposal adds a small, diffable semantic token layer (`apps/web/src/app/design-tokens.css`) and prototypes it on three representative surfaces:

1. **Runs board** (`features/requests/components/requests-home.tsx`, `request-row.tsx`, `prompt-box.tsx`)
2. **Chat + human gates** (`features/chat/components/chat-view.tsx`, `components/composer.tsx`, `components/approval-list.tsx`)
3. **Settings / Providers** (`features/admin/components/providers-view.tsx`, `settings-nav.tsx`, `settings/page.tsx`)

Shared primitives (`components/ui/*`) are also mapped to the new radius/type tokens so the prototype is coherent at the component level.

---

## 1. Audit — what the current visual language actually does

### 1.1 Design tokens

`apps/web/src/app/globals.css` currently holds:

- A complete light (`:root`) and dark (`.dark`) colour palette: canvas/ink `#f5f5f5`/`#0a0a0a`, raised card, muted/secondary/accent, status ok/warn/fail, diff add/del, chart series, sidebar, and Fumadocs mirror tokens.
- A radius scale (`--radius-sm`…`--radius-4xl`: 4/6/8/12/16/20/24px), introduced by `098d642` ("soften corner radius"), plus `--radius: 6px`.
- Font families (`--font-display`, `--font-mono`, `--font-sans`).
- **No** semantic type scale, **no** density scale, **no** elevation/surface tokens, **no** overlay token. Everything else is a literal Tailwind utility in TSX.

Because only radius tokens changed in `098d642`, the actual component surface did not follow the token scale: **242 `rounded-md`** usages, 5 `rounded-full`, 2 `rounded-sm`, 2 `rounded-lg`, 1 `rounded` across `apps/web/src/**/*.tsx`. Cards, inputs, buttons, chips and inline code all share `rounded-md` (6px), while the `Card` primitive uses `rounded-lg` (8px) and `Dialog` uses `rounded-lg` (8px). The 16–24px radius steps exist but are effectively unused.

### 1.2 Typography

Measured across `apps/web/src/**/*.tsx`:

| Utility | Uses | Notes |
| --- | ---: | --- |
| `text-xs` (12px) | 449 | Default chrome, metadata, rows, buttons |
| `text-sm` (14px) | 57 | Body, titles |
| `text-[11px]` | 187 | Mono metadata, labels, badges |
| `text-[10px]` | 60 | Uppercase eyebrows, counters |
| `text-[13px]` | 12 | Row descriptions |
| `text-[32px]`, `text-2xl` | 12 | Jersey 15 route titles |
| `text-[28px]`, `text-[22px]`, `text-[15px]`, `text-[9px]` | 13 | One-off sizes |

Competing patterns on the same screen:

- A route title is `font-display text-[32px]` on Settings/Providers, `font-display text-[28px]` on the Runs sections, `text-2xl` on the admin-locked Providers panel, and `font-display text-[24px]` in the top bar.
- Section labels are sometimes `font-mono text-xs font-semibold uppercase tracking-wider`, sometimes `font-mono text-[11px] uppercase tracking-wider`, sometimes `font-mono text-[10px] uppercase tracking-wider`.
- Body prose alternates between `text-sm`, `text-xs`, `text-[13px]` and `text-[15px] sm:text-sm` (the composer textarea / search field changes size at `sm`).

### 1.3 Spacing, density and layout rhythm

| Screen | Container | Vertical rhythm | Controls |
| --- | --- | --- | --- |
| Runs board | `max-w-[54rem]` or `67.5rem`, `px-4 sm:px-6`, `py-6 sm:py-9` | `space-y-9` (36px) | 32px row buttons, 36px search, 32px selects |
| Chat | reading column `max-w-[44rem]`, `px-4 py-6` | `space-y-6` (24px) | 32px header buttons, 28px selects |
| Providers | `max-w-4xl`, `p-4 sm:p-6 xl:px-10 xl:py-8` | `space-y-8` (32px) | 28px row buttons, 28/32px selects, 32px inputs |
| Settings / Account | `max-w-3xl`, same as Providers | `space-y-10` (40px) | — |

So four routes have four different page gutters, four different section gaps and four different max widths without a stated rule. The top bar is 48px, chat header 48px, rows `py-3.5` (14px), while dense settings rows use `py-3` (12px) and prompts use `pt-3.5 pb-3`. The result is not "one spacious screen" or "one compact screen" — it is mixed.

### 1.4 Component consistency and focus states

- `Badge` is the only `rounded-full` element in the system; `Dialog` is 8px; everything else is 6px.
- Focus is inconsistent: `Button`, `Badge` and `Tabs` use `focus-visible:border-signal focus-visible:ring-2`, while most hand-rolled inputs, selects and links only use `focus-visible:border-signal focus-visible:outline-none` (no ring). Several panels have no visible ring at all.
- Buttons are frequently re-styled at call sites (`className="h-7 px-2.5 text-xs"`, `className="px-3 text-xs"`) on top of the `Button` variant, so the variant system's sizing is bypassed.
- Icons mix `h-3.5 w-3.5`, `h-4 w-4`, `size-3.5`, `size-4`, `size-5` with no size rule.

### 1.5 Light/dark parity

Dark and light are token-driven for most colours, which is good. Remaining gaps:

- `DialogOverlay` hardcodes `bg-black/55` instead of a theme token; in light mode it is heavier than needed relative to the paper canvas.
- No `--overlay`, `--surface-inset` or `--border-subtle` tokens; hand-rolled code uses `bg-background` inside cards as a proxy for an inset surface (e.g. masked keys, select controls).
- Light mode relies on `--signal-text: #c93014` for text but `--signal: #ff4b2b` for fills; several places use `text-signal-text` and `bg-signal` correctly, while hover/active borders sometimes use raw signal, which is low-contrast on white for small text.
- Terminal ANSI overrides are light-mode-only special cases (acceptable, but worth noting).
- `bg-foreground/90`, `/85`, `/80` and `border-foreground/40` appear in a few places instead of semantic muted/strong tokens.

### 1.6 Representative screen findings

- **Runs board**: strongest hierarchy (Jersey 15 display + signal stripe for "Needs you"), but 36px section gaps push "Done" below the fold; row actions override `Button` to 32px while settings actions are 28px; titles are 14px and descriptions 13px while metadata jumps between 10px and 12px.
- **Chat + gates**: calm reading column and clear approval surface. The header mixes 11px metadata with 12px triggers; the composer and approval card share a 6px radius with inputs; approval buttons are manually resized; the header and composer use different horizontal gutters (`px-2 sm:px-3` vs `px-3 sm:px-4`).
- **Settings / Providers**: route heading is 30–32px while the same page's section heading is 11px uppercase; row panels are 6px radius with 16px padding, while `Card` elsewhere is 8px; controls alternate 28px and 32px and inputs use `text-xs` (12px) with no type token; the "Run defaults" panel uses three different text sizes in four lines.

---

## 2. Candidate token system

The full diffable token file is **`apps/web/src/app/design-tokens.css`** (imported at the top of `apps/web/src/app/globals.css`). It adds semantic CSS variables and maps them into Tailwind's `@theme` namespaces so components can use tokens directly.

### 2.1 Typography scale (8 steps)

| Token | Size / line-height | Use |
| --- | --- | --- |
| `text-micro` | 10px / 14px | Uppercase eyebrows, counters, dense labels |
| `text-meta` | 11px / 16px | Mono metadata, chips, chrome, compact controls |
| `text-body` | 13px / 20px | Default dense UI body, rows, descriptions, controls |
| `text-body-lg` | 15px / 24px | Composer/chat input, reading prose |
| `text-title` | 16px / 22px | Card and dialog titles |
| `text-display-sm` | 24px / 24px | Jersey 15 section headings (dense panels) |
| `text-display` | 28px / 28px | Jersey 15 page-section headings (Runs board) |
| `text-display-lg` | 32px / 32px | Jersey 15 route titles (Providers, Account) |

Rationale: collapse 9/10/11/12/13/14/15/22/24/28/30/32px into four working UI sizes plus three Jersey 15 display sizes. The prototype maps `text-[11px]`/`text-[10px]` to `text-meta`/`text-micro`, `text-[13px]` to `text-body`, `text-[15px] sm:text-sm` to `text-body-lg`, and the three display sizes to `text-display*`. Existing `text-xs`/`text-sm` remain valid Tailwind utilities for migration, but new code should use semantic tokens.

### 2.2 Radius scale (4 steps)

| Token | Value | Use |
| --- | --- | --- |
| `rounded-chip` | 4px | Badges, inline code, unlock chips |
| `rounded-control` | 6px | Buttons, inputs, selects, tabs, textareas |
| `rounded-panel` | 8px | Cards, panels, composer shell, provider rows |
| `rounded-dialog` | 12px | Modal dialogs, popovers (larger surface = softer edge) |

This removes the unused 16/20/24px steps and gives the product a hierarchy: chips are tighter than controls, controls tighter than panels, dialogs softer than panels. The prototype updates `Badge`, `Button`, `Card`, `Dialog`, `Input`, `Textarea`, `Tabs` and the three representative screens to use these names.

### 2.3 Density scale

| Token | Value (mobile → xl) | Use |
| --- | --- | --- |
| `--df-control-h-xs` / `sm` / default / `lg` | 24 / 28 / 32 / 36px | Button and form control heights |
| `--df-gutter` | 16 → 24 → 32px | Page horizontal gutter |
| `--df-page-y` | 24 → 28 → 32px | Page vertical padding |
| `--df-section-gap` | 28px | Vertical gap between page sections |
| `--df-panel-pad` | 16px | Default panel padding |
| `--df-row-pad-y` | 12px | List row vertical padding |

The prototype exposes `.df-page` (flex column, section gap, responsive padding), `.df-panel` (panel border/radius/card surface), `.df-eyebrow` and `.df-meta` layout primitives. The Runs board now uses one page shell for both list widths (`max-w-[67.5rem]` with progress, `max-w-[56rem]` without), Providers/Account share the same `.df-page` shell, and the Chat reading column uses the same gutter/vertical rhythm.

### 2.4 Colour and surface tokens

The existing palette is preserved. Added aliases:

- `--df-surface-inset` (`#ebebeb` light / `#0f0f0f` dark)
- `--df-border-subtle` (`#e4e4e4` / `#1f1f1f`)
- `--df-overlay` (`rgba(10,10,10,0.55)` light / `rgba(0,0,0,0.65)` dark)

`DialogOverlay` now uses `bg-overlay`. Status/signal semantics from `globals.css` remain unchanged: signal red for brand, focus, approvals and primary CTA emphasis; status ok/warn/fail for machine outcomes; no hardcoded `zinc-*`/`emerald-*`/`rose-*`.

### 2.5 Component guidance

- **Buttons**: use `size` (`xs` 24px, `sm` 28px, default 32px, `lg` 36px) instead of call-site `h-7`/`text-xs` overrides. Row actions use `size="sm"`; primary header/CTA uses default.
- **Inputs/selects**: `rounded-control`, `text-body` (or `text-meta` for dense mono chrome), height token; always include `focus-visible:ring-2 focus-visible:ring-signal/35` (follow-up work to finish across remaining screens).
- **Panels**: `df-panel` or `rounded-panel` + `p-[var(--df-panel-pad)]`; never `rounded-control` on a card.
- **Badges/chips**: `Badge` now uses `rounded-chip` and `text-meta`; inline code uses `rounded-chip`.
- **Page shell**: one `.df-page` per route with a single max-width; section headings use `font-display text-display*`; eyebrows use `.df-eyebrow`; metadata uses `.df-meta`/`text-meta`.
- **Lists/rows**: `py-[var(--df-row-pad-y)]` (12px), title `text-body`, description `text-body text-muted-foreground`, meta `font-mono text-meta`.

---

## 3. Before / after visual grid

> **All images are mockups** (self-contained SVG rasterised to PNG with resvg). They approximate the current screen and the token treatment; they are not screenshots of a running build.

### Runs board

| Light paper | Dark ink (default) |
| --- | --- |
| ![Runs board before/after — light mockup](./before-after-runs-light.png) | ![Runs board before/after — dark mockup](./before-after-runs-dark.png) |

### Chat + human gates

| Light paper | Dark ink (default) |
| --- | --- |
| ![Chat and gate before/after — light mockup](./before-after-chat-light.png) | ![Chat and gate before/after — dark mockup](./before-after-chat-dark.png) |

### Settings / Providers

| Light paper | Dark ink (default) |
| --- | --- |
| ![Providers before/after — light mockup](./before-after-providers-light.png) | ![Providers before/after — dark mockup](./before-after-providers-dark.png) |

SVG sources: `before-after-*.svg` in this folder (`runs`, `chat`, `providers` × `light`, `dark`).

---

## 4. What is actually implemented on this branch

- `apps/web/src/app/design-tokens.css` — new token file (type, radius, density, surface/overlay aliases, `@theme` mappings, `.df-page`/`.df-panel`/`.df-eyebrow`/`.df-meta`).
- `apps/web/src/app/globals.css` — imports `design-tokens.css`.
- `apps/web/src/components/ui/{button,badge,card,dialog,input,textarea,tabs}.tsx` — mapped to semantic radius/type/height tokens; dialog overlay uses token.
- **Runs board**: `features/requests/components/{requests-home,request-row,prompt-box}.tsx`.
- **Chat + gates**: `features/chat/components/chat-view.tsx`, `components/{composer,approval-list}.tsx`.
- **Settings / Providers**: `features/admin/components/providers-view.tsx`, `app/(control-plane)/_components/settings-nav.tsx`, `app/(control-plane)/settings/page.tsx`.
- `apps/web/content/docs/developers/extending-control-plane.mdx` — updated the Design System section (it still described the old 2px radii) and documented the new tokens and prototype.

Not changed: remaining screens (Blueprint graph, analytics, benchmarks, scores, repo secrets, onboarding, factory manager, docs site). They inherit the shared primitive tokens (`Button`/`Badge`/`Card`/`Dialog`/`Input`), so they should shift subtly but were not individually audited or migrated.

---

## 5. Tradeoffs

1. **13px body vs 14px (`text-sm`)**: 13px matches the existing `text-[13px]` row descriptions and keeps dense operator screens scannable, but it is 1px smaller than Tailwind's default `text-sm`. On low-DPI displays it can read slightly small; if feedback says so, change `--df-text-body` to 14px in one place.
2. **11px mono meta vs 12px `text-xs`**: Consolidating 187 `text-[11px]` and many `text-xs` usages into one step reduces noise, but 11px mono uppercase/labels should be used sparingly; body copy must use `text-body`/`text-body-lg`.
3. **8px panels / 6px controls / 4px chips**: sharper than typical consumer SaaS cards (which often use 10–16px), but coherent with the existing "softened 6px" direction and the monochrome paper/ink identity. Dialogs use 12px to signal elevation.
4. **Token names vs Tailwind defaults**: keeping existing `rounded-md`/`text-xs` utilities valid avoids a giant migration diff, but means two vocabularies coexist during the transition. A follow-up could alias or run a codemod once the proposal is accepted.
5. **Prototype scope is partial**: applying tokens to shared primitives touches every route subtly. Without running the real build/browser tests in this sandbox, we cannot confirm there are no visual regressions on un-prototyped screens (e.g. tight rows where 13px text or 24/28px button heights wrap differently).
6. **Mockups are approximations**: they use system fallback fonts instead of bundled Jersey 15 / IBM Plex Mono / Geist, so letterforms and exact widths differ from the real app. Spacing/type/radius relationships are what they demonstrate.
7. **No dark-mode `prefers-color-scheme` change**: dark remains the explicit default (`<html className="dark">`), light is toggled via `next-themes`; tokens cover both, no behavioural change.

---

## 6. Effort to ship

| Slice | Work | Estimate |
| --- | --- | --- |
| 1. Tokens + primitives | Merge `design-tokens.css`, `@theme` mappings, `.df-*` primitives; land `ui/*` updates; run visual QA light/dark on every route | 0.5–1 day |
| 2. Screen migration | Replace arbitrary `text-[Npx]`, ad-hoc `h-7`/`h-8` overrides, `rounded-md` on panels/cards, and per-page gutters across the ~12 routes; finish consistent focus rings on inputs/links | 2–3 days |
| 3. Cleanup + guardrails | Remove unused radius steps (`2xl`–`4xl`) or map them; add a lint/review checklist or stylelint rule for arbitrary `text-[Npx]`; update `/docs` overrides; update docs/screenshots | 1 day |
| 4. E2E/visual QA | Build web/demo, run `bun run test:web`, check light/dark and mobile/desktop breakpoints, re-record demo if needed | 1–2 days |

Total: roughly **4–7 engineering days** for a full rollout, or **1–2 days** for tokens + primitives + the three prototype screens if the team wants to stop at a smaller slice.

---

## 7. Open questions

1. **Default density**: should the Control Plane default to this 13px/28px-gap density, or expose a Compact/Comfortable toggle (persisted like the sidebar width)? Our recommendation: ship this single middle density first, revisit only if operator feedback asks for it.
2. **Radius direction**: is 8px the right softness ceiling for panels, or should the product return to the sharper 2–4px "terminal paper" look? The current branch continues `098d642`'s soften direction; a flat 4px world is cheaper and very on-brand if preferred.
3. **Body size**: 13px vs 14px (`text-body`). Need a quick readability check on real IBM Plex Mono + Geist at 100% zoom.
4. **Mono vs sans for controls**: current UI uses mono for almost all chrome/labels. Should controls remain mono (operator/CLI feel) or move inputs/body to Geist and reserve mono for metadata/code?
5. **Badge shape**: we chose 4px chips over the current `rounded-full`. Should status badges stay pill-shaped to differentiate status from labels?
6. **Docs alignment**: `/docs` uses Fumadocs components with its own radius overrides in `globals.css`; should the new radius/type tokens become the source of truth for docs too, or stay Control Plane-only for now?
7. **Focus ring rollout**: do we want a global `:focus-visible` ring util/component so hand-rolled inputs/links cannot forget it, and if so should it be signal red at reduced alpha or a neutral ink ring?
8. **Dark-mode contrast**: signal red `#ff4b2b` as text on `#0a0a0a` is readable, but small 10–11px mono labels in signal text are borderline. Should we add a `--signal-text-strong`/lighter tint for dense dark-mode labels?

---

## 8. Verification

**What was checked in this sandbox**

- `git diff` reviewed manually for scope; no `node_modules`, logs, or scratch files added under `/workspace`.
- `node apps/web/scripts/check-imports.mjs` → **passed** (144 files; no cross-feature, shared→app/feature, or barrel violations).
- `esbuild.transformSync(..., { loader: "tsx", jsx: "automatic" })` on all 16 changed TSX files (installed under `/tmp/tools`, not in the repo) → **all parsed cleanly**.
- Mockups rendered with `@resvg/resvg-js` under `/tmp/tools` and visually inspected for clipping/overlap in light and dark mode.

**What could NOT be verified (sandbox limits)**

- `bun install` was intentionally not run inside `/workspace`; dependencies are absent.
- `bun run typecheck` / `next typegen` / `tsc --noEmit` — **not run** (requires `node_modules` and Next typegen).
- `bun run build:web` / `build:demo` / `build:site` and full `bun run verify` — **not run** (memory/time and snapshot limits; `node_modules` absent).
- `bun run docs:check` / `npx @fumadocs/cli agent` — **not run** (`next-validate-link` / Fumadocs CLI deps not installed).
- `bun run test:web` — **not run** (Playwright/Chromium not installed and builds unavailable).
- Real browser screenshots — **not captured**; visual evidence is mockups only.
- Tailwind CSS compilation of the new `@theme` keys and `@import "./design-tokens.css"` was not executed; the syntax follows Tailwind v4's documented `--text-*`, `--radius-*`, `--color-*` namespaces and arbitrary `var(--…)` utilities, but a real `next build` is the first thing to run in CI/locally before merging any follow-up.
