# Prototype T1 — Control Plane information architecture & navigation

> **Status:** exploratory prototype on `prototype/t1-ia-nav`. Not intended to merge as-is; it is a
> proposal with runnable UI changes and mockup visual evidence. No dependencies were installed and
> no Next.js build was run in the sandbox (see **Verification** at the end).

## TL;DR

The Control Plane already does the hard part: most one-time top-level pages from the original
ticket are now **legacy redirects** into four real workspaces:

- **Work** — `/` (start a run, approve what needs you, follow working/done work) and `/chat?id=`
  (one run or Blueprint conversation, changes, details).
- **Workspaces** — `/manager` (Factory Manager workspaces, tasks, library, runs, settings).
- **Factory** — `/settings/admin/factory` (overview / Blueprint / Factory files).
- **Measure + administer** — `/settings/admin/{scores,benchmarks,analytics,providers,secrets}`
  and `/settings`.

The remaining navigation problem is **presentation and naming**, not missing pages:

1. **Factory and Measure are hidden under Settings → Admin.** Operators, viewers, and even admins
   think of the Blueprint, scores, benchmarks, and spend as workflow steps, not account settings.
2. **The three surfaces have three different navigation shells.** Home/chat use a work sidebar,
   settings uses a separate Account/Admin sidebar, and Factory Manager has its own header.
3. **Jargon and overloaded words** (`Server factory` vs `Factory Manager` vs `Workspace`,
   `Chat` for a run detail page, `Scorer evaluations` vs `Scores`, `Analytics` mixing spend and
   webhooks) make destinations hard to distinguish.
4. **There is no single overview of the workflow.** `/settings` is only an account page, so the
   only way to discover Factory/Measure is to guess they live under a gear icon.

The prototype proposes a **grouped, workflow-shaped navigation** with four primary sections
(**Work**, **Workspaces**, **Factory**, **Measure**) and **Settings & admin** as account/server
configuration. Existing URLs and deep links stay valid. The prototype ships:

- a shared grouped nav model and component (`src/lib/control-plane-nav.ts`,
  `src/components/control-plane-nav.tsx`), used by both sidebars;
- a redesigned **Settings sidebar** that exposes primary destinations and secondary links;
- a compact **Go to** block in the work sidebar on Home/Chat;
- a restructured **Settings & admin hub** at `/settings` (workflow cards + account + server +
  admin links);
- a new **Quality & spend hub** at `/settings/admin/quality` that explains and dispatches to
  Scores, Benchmarks, and Analytics.

## 1. Inventory — every route and the job it serves

### 1.1 Canonical Control Plane routes in this checkout

| Route | Current screen | User job | Overlap / jargon / dead end |
| --- | --- | --- | --- |
| `/` | Home: prompt box + **Needs you / Working / Done** rows; sidebar with Workspaces, work list, New run, Search, Docs/Account/Settings | Start work, approve gates, follow work | Good landing, but Factory and Measure are not visible. Sidebar mixes global nav, workspace list, and run history. |
| `/chat?id=<id>` | One run or whole Blueprint as a conversation/terminal, with Changes, Details, Blueprint/Factory files panels | Watch/approve a run, review diff/PR, reply, stop, continue | Route name says "chat"; users think of it as a run. Its sidebar duplicates the Home sidebar. Blueprint and factory files live inside a run panel. |
| `/manager?id=<id>` | Factory Manager workspace: manager chat, multiplexer panes for Runs/Tasks/Library/Settings, docked approvals, worker inspector | Coordinate ongoing work, maintain task board/library, inspect workers | "Factory Manager" sounds like the whole product/factory config, but it is specifically workspace coordination. Has its own header and no link to Factory/Measure. |
| `/onboarding` | Full-screen first-run wizard: sign-in → provider key → defaults | Admin setup | Correctly isolated; no issue except discoverability after skipping (handled by banner). |
| `/settings` | Account page: user/role/sign-out + server details | Check account, role, server info | Only an account page; not a hub. Hidden under a gear; does not explain where the rest of the workflow lives. |
| `/settings/admin/factory` | Server factory: tabs **Overview**, **Blueprint**, **Factory files** | Inspect what the server runs, health, Blueprint graph, read-only factory source | Central to the workflow but buried under "Admin". "Server factory" vs "Factory Manager" ambiguity. Tabs are good. |
| `/settings/admin/providers` | Providers: API keys, test/replace, default agent/model | Admin: configure model access | Correctly admin-only; belongs in Settings & admin. |
| `/settings/admin/secrets` | Repo secrets: write-only per-repo credentials | Admin: manage repository credentials | Correctly admin-only; belongs in Settings & admin. |
| `/settings/admin/scores` | Scorer evaluations: pass rate, avg score, failing rows, missing scores | Inspect quality of finished runs/tasks | Label "Scores" vs page title "Scorer evaluations" vs "Quality". Buried under Admin though readable by non-admins. |
| `/settings/admin/benchmarks` | Benchmark suites and matrix trials | Compare model/agent configurations | Distinct from Scores, but discoverable only under Admin. Title uses "matrix trials" jargon. |
| `/settings/admin/analytics` | Spend analytics (tokens/USD by worker/model/day) + webhook deliveries inspector | Understand cost/usage and inspect webhook deliveries | Two jobs on one page ("Spend & activity"), buried under Admin; "Analytics" is too generic. |
| `/docs` | Integrated Fumadocs site | Read help/docs | Out of Control Plane IA scope; keep as utility link. |

### 1.2 Legacy routes that still resolve in this checkout

`src/lib/control-plane-routes.ts` redirects old destinations in the browser (static export has no
server redirects):

| Old URL(s) | Redirect target | Notes |
| --- | --- | --- |
| `/runs`, `/runs?run=`, `/runs?runId=`, `/?run=` | `/` or `/chat?id=<run>` | Old run list/board/detail. |
| `/gates`, `/?tab=gates` | `/` | Gates are now approvals on Home rows. |
| `/foreman` | `/manager` | Factory Foreman is part of Factory Manager now. |
| `/studio`, `/settings/admin/studio`, `/?tab=studio` | `/settings/admin/factory?view=files` | Old Studio is read-only Factory files. |
| `/blueprints`, `/settings/admin/blueprint`, `/?tab=blueprint` | `/settings/admin/factory?view=blueprint` (or `/chat?id=<task>` with `?task=`) | Blueprint visualizer is a Server factory tab. |
| `/scores`, `/benchmarks`, `/analytics` and `/?tab=...` | `/settings/admin/<name>` | Reports moved under Settings. |

The ticket's list of "many top-level destinations" is therefore mostly the **pre-consolidation**
state: `/chat`, `/runs`, `/studio`, `/foreman`, `/gates`, `/blueprints`, `/scores`, `/benchmarks`,
`/analytics`, `/manager`, `/settings`, `/onboarding`. Today only `/`, `/chat`, `/manager`,
`/onboarding`, `/settings*` are live screens. Overlap and redundancy now show up as:

- **Overloaded nouns:** *Factory* = server factory, repo factory, Factory Manager, or a factory
  graph. *Workspace* = Factory Manager workspace (also a sandbox/working-directory concept in
  docs). *Chat* = a whole run or Blueprint, not just a message thread.
- **Hidden workflow stages:** The Blueprint (configure) and Measures (quality/spend) are two of
  the six workflow steps in the ticket, yet both live inside **Settings → Admin**.
- **Dead ends / inconsistent exits:** `/manager` has its own header and no route into Factory or
  Measure; `/settings/*` has no route back into Work except "All runs"; Home/Chat sidebars have no
  route to Factory or Measure. Mobile only gets icon links in the top bar.
- **Admin vs non-admin confusion:** The Settings nav calls the whole lower section "Admin", but
  **Server factory**, **Scores**, **Benchmarks**, and **Analytics** are visible to operators and
  viewers. Only Providers and Repo secrets are actually admin-only.
- **Page-level naming drift:** Nav says "Scores", page says "Scorer evaluations"; nav says
  "Analytics", page says "Spend Analytics" and also includes webhooks; nav says "Benchmarks", page
  says "Benchmark suites & matrix trials".

## 2. Proposed information architecture

### 2.1 Mental model

Follow the six workflow steps from the ticket, but collapse them into **four primary places**
plus settings:

```text
Work (do)            → Start, follow, approve, inspect a run/diff/PR
Workspaces (coordinate) → Factory Manager workspaces, tasks, docs, parallel runs
Factory (configure)  → What the server runs: Overview · Blueprint · Factory files
Measure (learn)      → Quality (Scores · Benchmarks · Spend & activity)
Settings & admin     → Account · Providers · Repo secrets
```

Why not one primary item per workflow step? **Work** already owns launch → approve → review diff
as one continuous inbox, and **Measure**'s three views answer related questions about finished
work. Keeping them as sections avoids a 12-item nav while letting the user see the whole loop.

### 2.2 Navigation structure

**Primary (left sidebar, always visible on desktop):**

| Group | Primary item | Secondary links / tabs |
| --- | --- | --- |
| **Work** | Work inbox `/` | Run detail `/chat?id=` (contextual; no separate nav item) |
| **Workspaces** | Workspaces `/manager` | Workspace list in sidebar (existing); Tasks/Library/Runs/Settings stay inside `/manager` |
| **Factory** | Server factory `/settings/admin/factory` | Blueprint `?view=blueprint`, Factory files `?view=files` |
| **Measure** | Quality `/settings/admin/quality` *(new hub)* | Scores, Benchmarks, Analytics (existing routes) |
| **Settings & admin** | Account `/settings` | Providers *(admin only)*, Repo secrets *(admin only)* |

- **Settings & admin** is deliberately last and visually quieter; it is not part of the daily
  loop except for the new `/settings` overview/hub.
- **Docs** stays a utility link (footer/sidebar + header), not a workflow stage.
- **Onboarding** stays a full-screen wizard; it is reached by first-run routing and the
  "Configure providers" banner, not by the sidebar.
- **Mobile:** the existing top bar stays; the same groups appear horizontally at the top of
  Settings pages and behind the work sidebar toggle. A future pass can add a bottom tab bar
  (Work · Workspaces · Factory · Measure) if mobile testing supports it.

### 2.3 Naming changes proposed

| Current | Proposed visible name | Why |
| --- | --- | --- |
| "Admin" section containing factory + reports | **Measure** (reports) and **Factory** (config) | Those pages serve the everyday workflow; only Providers and Repo secrets are admin-only. |
| "Server factory" (only in Settings) | **Factory → Server factory** | Clarifies it is the server-wide factory, distinct from a repo's `factory/` and from Workspaces. |
| "Factory Manager" | **Workspaces** (with "Factory Manager" kept inside the workspace) | The primary job is managing ongoing workspaces; "Factory Manager" sounds like global factory config. |
| "Analytics" | **Quality & spend → Spend & activity** | Says what the page actually answers; keeps `/settings/admin/analytics` URL. |
| "Scorer evaluations" | **Quality scores** | Matches nav label and the "Measure" question ("did it meet the rubric?"). |
| "Chat" for `/chat?id=` | Keep route; call it **Run** / **Run & Blueprint** in surrounding copy | It is a full run/Blueprint surface, not only chat. |
| "New run" / "All runs" | Keep **New run**; use **Work inbox** as section name | "All runs" understates approvals and Workspaces. |

To keep existing e2e tests and bookmarks working, the prototype keeps the existing accessible
link names (`Scores`, `Benchmarks`, `Analytics`, `Server factory`, `Providers`, `Repo secrets`,
`Account`) and route paths. Renames above are the target copy for a follow-up PR once tests and
docs are updated together.

### 2.4 Default landing experience

- `/` remains the default landing experience: prompt box + **Needs you / Working / Done**.
- Add a lightweight **Go to** block in the work sidebar exposing the four primary places
  (Work inbox, Workspaces, Server factory, Quality) so the workflow is discoverable from day one
  without a separate dashboard.
- Make `/settings` a **Settings & admin hub**: workflow cards (Work inbox, Workspaces, Server
  factory, Quality & spend), account card, server summary, and admin configuration cards.
- Make `/settings/admin/quality` the **Measure hub**: three plain-language cards for Scores,
  Benchmarks, and Spend & activity, plus a short explanation of how they relate.

## 3. What this prototype changes in the app

| File | Change |
| --- | --- |
| `apps/web/src/lib/control-plane-routes.ts` | Adds `ADMIN_ROUTES.quality` (`/settings/admin/quality`). Existing routes and legacy redirects unchanged. |
| `apps/web/src/lib/control-plane-nav.ts` | New shared nav model: four groups + settings group, primary/secondary flags, role/feature filters, and active-href matching (including `?view=` tabs). |
| `apps/web/src/components/control-plane-nav.tsx` | New shared grouped nav component (sidebar and compact variants), wrapped in `Suspense` for `useSearchParams` under static export. |
| `apps/web/src/app/(control-plane)/_components/settings-nav.tsx` | Replaces Account/Admin lists with the grouped workflow nav; preserves `aria-label="Settings"` and existing link names. |
| `apps/web/src/features/requests/components/request-sidebar.tsx` | Adds a compact **Go to** block to the work sidebar linking Work inbox, Workspaces, Factory, Quality. Existing work list, Workspaces list, New run/Search, Docs/Settings remain. |
| `apps/web/src/app/(control-plane)/settings/page.tsx` | Restructures `/settings` into a Settings & admin hub while keeping the Account heading/role/sign-out and server details. |
| `apps/web/src/app/(control-plane)/settings/admin/quality/page.tsx` | New Measure hub page explaining and linking Scores, Benchmarks, and Analytics. |

All existing functionality remains reachable at its existing URL; no API, server, or legacy
redirect behavior is removed. Imports follow the Bulletproof React layer rules
(`lib`/`components` → `features` → `app`, no cross-feature imports, no barrels).

## 4. Rationale

- **Low-risk, high-clarity:** Route names stay stable, so bookmarks, CLI links, docs deep links,
  and the static-export redirect map keep working. Most value comes from regrouping and naming.
- **Expose workflow, not implementation:** The sidebar mirrors the user's loop (start → approve →
  configure → measure), not internal nouns (Studio, Foreman, Gates, Scorer engine).
- **Role truthfulness:** Only Providers and Repo secrets claim to be Admin; Factory and Measure
  are visible to anyone who can view runs.
- **One component, two shells:** Sharing `ControlPlaneNav` across the work sidebar and settings
  sidebar prevents the two surfaces from drifting again.
- **Progressive disclosure:** Primary items get one-line hints; sub-tabs live inside their
  section. The Measure hub keeps Scores/Benchmarks/Analytics from collapsing into one overloaded
  page.

## 5. Tradeoffs

- **Extra click for direct Scores/Benchmarks/Analytics users:** Putting them behind a hub adds a
  landing page, though the full sidebar still shows direct links to all three. Alternative: keep
  only direct links and skip the hub—cheaper, but the distinction between them stays unexplained.
- **Sidebar height on Home/Chat:** Adding a **Go to** block crowds the work list, especially on
  short viewports; the sidebar already scrolls. Alternative: collapse Go to into four icon-only
  tiles or move it to a top switcher.
- **Terminology churn:** Renaming "Factory Manager" to "Workspaces" can confuse existing docs,
  screenshots, and tests. The prototype keeps current labels/accessible names, so a follow-up
  needs a coordinated docs/test copy pass.
- **No new route guardrails:** `/settings/admin/quality` is a static page inside the existing
  `(control-plane)` layout, inheriting auth/shell behavior. It intentionally makes no API calls.
- **Mobile not redesigned:** The prototype keeps responsive nav wrapping and does not add a new
  mobile tab bar, which may be the highest-value next step for phone users.

## 6. Effort to ship

| Phase | Scope | Rough effort |
| --- | --- | --- |
| 1. Nav model + shared component (this prototype) | `control-plane-nav.ts`, `control-plane-nav.tsx`, `settings-nav.tsx`, work sidebar Go-to, `/settings` hub, Quality hub | ~1–2 days incl. review |
| 2. Copy & test alignment | Rename visible labels where proposed (Factory Manager → Workspaces, Analytics → Spend & activity, etc.), update Playwright/unit expectations and docs pages (`index.mdx`, `studio-and-analytics.mdx`, `factory-manager.mdx`, `control-plane` skill note) | ~1 day |
| 3. Mobile nav pass | Bottom tab bar or drawer for primary sections; touch targets; e2e at phone width | ~1–2 days |
| 4. Polish | Active-state keyboard/a11y audit, optional "recent" section, settings hub live status (provider/health badges), screenshot refresh | ~1 day |

**Total to ship safely with docs + e2e:** ~3–5 engineering days, split across the phases above.

## 7. Open questions

1. Should **Factory Manager** be renamed to **Workspaces** in the UI, or kept as "Factory Manager"
   to match existing docs/positioning? (Prototype keeps the internal label, uses "Workspaces" in
   nav.)
2. Is `/settings/admin/quality` an acceptable new static-export route, or should Measure stay
   only in the nav sidebar without a hub page? If kept, should it live at `/quality` instead of
   under `/settings/admin/` for a cleaner URL?
3. Should the **work sidebar** show only the four primary destinations (compact), or should it
   embed the full grouped nav like Settings?
4. Should legacy redirect routes be kept indefinitely, or retired behind a redirect doc/deprecation
   note once telemetry shows no hits?
5. For mobile, do we prefer a bottom tab bar (Work · Workspaces · Factory · Measure) or a
   slide-over drawer from the existing top bar?
6. Should **Analytics** stay a combined Spend + Webhooks page, or split "Spend" from "Webhook
   deliveries" under Measure?

## 8. Visual evidence

All images in this folder are **mockups** rendered for this proposal, not live app screenshots
(no headless browser/Chromium was available in the sandbox).

| Before | After |
| --- | --- |
| `before-home.svg` / `.png` — Home today: work sidebar has no Factory/Measure entry | `after-work.svg` / `.png` — Work sidebar with compact **Go to** group + existing work list |
| `before-settings.svg` / `.png` — Settings nav lumps reports under Admin | `after-settings-hub.svg` / `.png` — Grouped sidebar + Settings & admin hub |
| — | `after-quality-hub.svg` / `.png` — New Measure hub (`/settings/admin/quality`) |
| `before-after.gif` — 4-frame before/after tour (Home and Settings) | |

## 9. Verification & sandbox limitations

- **Ran:** `node apps/web/scripts/check-imports.mjs` (passed, 147 files, after new files);
  `bun build --no-bundle` (Bun 1.5 installed under `/tmp`, not in the workspace) on each changed
  TS/TSX file (all transpiled cleanly); manual diff review for types, imports, and existing route
  behavior.
- **Not run:** `bun install`, `bun run typecheck`, `bun test`, `bun run build:web`, Playwright
  e2e, and full `bun run verify`. The sandbox has no project `node_modules` and is limited to
  2 vCPU / 3 GB RAM; installing Next.js/Tailwind and building would exceed the workspace snapshot
  limits for this run. CI on the draft PR should run the full gate.
- **Docs contract:** production code changed, so this branch carries a
  `No docs needed:` commit line explaining that it is an exploratory draft prototype with its
  proposal under `docs/prototypes/t1-ia-nav/`. Before merging, the Code-Surface mapping pages for
  `apps/web/src/` (`studio-and-analytics.mdx`, `extending-control-plane.mdx`, `index.mdx`) must be
  updated alongside the shipped IA changes.
