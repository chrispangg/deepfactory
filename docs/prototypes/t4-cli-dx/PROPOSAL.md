# T4 — Developer experience: CLI & local startup (prototype)

**Status:** Prototype proposal — do not merge to `main` directly.
**Branch:** `prototype/t4-cli-dx`
**Scope:** additive CLI/DX improvements, root scripts, and the matching README/quickstart/CLI-reference diff. Existing command semantics stay intact.

> **Visual evidence note:** the SVGs/PNGs under this folder are **labelled mockups reconstructed from the CLI's actual output templates**, not live terminal captures (this sandbox forbids `bun install` and builds in `/workspace`). `walkthrough.cast` is a simulated asciinema v2 replay of the same flow. Play it with `asciinema play docs/prototypes/t4-cli-dx/walkthrough.cast` or any asciinema v2 player.

## Visual evidence

| Before | After |
| --- | --- |
| [before-terminal.svg](./before-terminal.svg) / [before-terminal.png](./before-terminal.png) | [after-terminal.svg](./after-terminal.svg) / [after-terminal.png](./after-terminal.png) |
| ![Before mockup](./before-terminal.png) | ![After mockup](./after-terminal.png) |

Simulated replay: [`walkthrough.cast`](./walkthrough.cast)

## 1. Current developer path (before)

Measured on the checked-in `README.md`, `apps/web/content/docs/(user-guide)/quickstart.mdx`, `package.json`, and `apps/cli/src/cli.ts`.

### Clone -> serve sample factory -> launch a run

| Path | Shell steps | Commands |
| --- | --- | --- |
| **Local Bun CLI (README/quickstart)** | **6** (+2 terminals) | `git clone …` → `cd deepfactory` → `bun install` → `bun run build:web` → `bun run serve -- --sandbox local` (or `bun run serve:sample` for the sample) → `bun run run:sample:mock` (or `./apps/cli/src/index.ts run "…" examples/sample-factory --worker implementer --harness mock --sandbox local`) |
| **Docker Compose (README)** | **4** (+ multi-GB image build) | `git clone …` → `cd deepfactory` → `cp .env.example .env` → `docker compose up --build`; first run builds `deepfactory-agents:2` (~2.8 GB) and the UI is used for the first run |
| **Local serve only (clone -> UI)** | **5** | clone → cd → install → `build:web` → `serve` |

### Help/error audit highlights

- Top-level `deepfactory --help` is a 38-line wall of commands and long flag lists, mixes "Send work to a server" before "Work on this machine", has no examples, and calls `inspect`'s output `Factory IR` and `validate`'s rules `SPEC.md`.
- Every `<command> --help` prints the same global wall; there is no per-command help.
- Unknown command prints only `Unknown command 'x'. Run 'deepfactory --help' for usage.` — no nearest-command suggestion.
- `serve` on a folder without `factory.yaml` prints `Cannot serve invalid factory at /path:` followed by raw diagnostics, with no hint to point at `examples/sample-factory`.
- `validate` success ends with one count line and no next step. `doctor` checks `bun`/`git`/`docker` but not `node`, although Node >= 22 is required for `build:web`; it also exits `0` with `[MISSING]` entries and no explanation of what to do.
- `serve` prints 12+ internal status lines (`State`, `Artifacts | Secrets`, `Sandbox | Harness`, `Worker`, `Manager`, `Factories`, `Sign-in`) and no "open this URL / sign in here / run this next" summary.
- Missing Web UI build is reported as `Web UI: API-only (run apps/web dev or build apps/web)` instead of the exact one-line build command.
- Local runs repeat `--harness mock --sandbox local` everywhere; the helpful root scripts are named `validate:factory`, `run:factory:mock`, `run:sample:mock`, `serve:sample`, which are not discoverable from `--help`.
- README and quickstart disagree on order and invocation (`bun run serve -- --sandbox local` vs `./apps/cli/src/index.ts agent run` vs `bun run build:web && bun run serve`).
- `parseFlags` accepts unknown `--flags` silently on non-work commands (a typo can be ignored instead of rejected). Not changed in this prototype; listed as follow-up.

## 2. Proposed design (and what this branch prototypes)

### A. One-command local start (`bun run quickstart`, `deepfactory start`)

- Add `deepfactory start [dir]` as a local-first alias of `serve`:
  - keeps `serve` semantics and every flag (existing `serve` tests and Docker entrypoint keep working);
  - defaults to the local sandbox and `auto` harness (which already falls back to `mock` without a provider key);
  - checks for `factory.yaml` first and prints a copy-paste pointer to `examples/sample-factory` when missing;
  - replaces the vague API-only line with `Web UI: not built — run \`bun run build:web\` then restart (API-only for now)`;
  - prints a **Next steps** block: Open URL, Docs URL, sign-in/admin-key hint (when auth is on), smoke-test command, Ctrl-C.
- Root scripts:
  - `bun run quickstart` → `bun run build:web && bun run start:sample` (one command after `bun install` builds the Web UI and serves the sample factory with `--harness mock --sandbox local`);
  - `bun run start` → serves the repository's own `factory/` + `factory/runtime.yaml` once the Web UI is built;
  - `bun run start:sample` → serves `examples/sample-factory` with mock/local.
- Docker entrypoint allowlist gets `start` so the image entrypoint forwards it (matching the existing `--help`/entrypoint test).

**New clone -> serve sample -> launch run path: 4 shell steps + 1 smoke run** (`git clone` → `cd` → `bun install` → `bun run quickstart` → `bun run run:sample:mock` in another terminal). The Web UI prompt box is the zero-extra-command first run.

### B. Progressive, friendlier help

- Top-level `--help` now opens with **Start here** (`start`, `start examples/sample-factory --harness mock --sandbox local`, `help [command]`) before the grouped command reference, and ends with a pointer to per-command help.
- New `deepfactory help <command>` and `deepfactory <command> --help` (same output) with summary, usage, flags explained, examples, and **Next** hints. Subcommands resolve too (`deepfactory agent run --help` → `agent run` topic). 38 topics are covered in `apps/cli/src/help.ts`.

### C. Clearer errors with next-step suggestions

- Unknown command: `Unknown command 'valdate'. Did you mean 'validate'?` + help hint (Levenshtein distance threshold, stable first match).
- Missing factory for `start`/`serve`: names the resolved folder and prints the exact command pointing at `examples/sample-factory`.
- `validate` success prints **Next steps**: `inspect`, `start`, `run` (omitting the path when it was auto-detected).
- `doctor` now also checks `node`, and when checks fail prints targeted tips (secrets, local sandbox without Docker, validate errors, Node for Web UI).
- `start` error/serve output described above.

### D. Docs aligned with the shipped flow

- `README.md`: local quickstart is now `bun install` + `bun run quickstart`; explains `start` / `start:sample` / `serve`, per-command help, and typo suggestions.
- `apps/web/content/docs/(user-guide)/quickstart.mdx`: local steps reordered to install → one-command start → launch a run in another terminal; shows the new `start` output/Next steps; mentions `deepfactory help`.
- `apps/web/content/docs/(user-guide)/reference/cli.mdx`: new **Getting Help** section and **`deepfactory start [dir]`** reference with output; `serve` points to `start` as local-first alias.
- `apps/web/content/docs/(user-guide)/foundry-config/validation-and-inspection.mdx`: updated `validate` Next steps output and `doctor` Node line.
- `apps/web/content/docs/developers/contributing.mdx`: `bun run quickstart` / `bun run start` / `start:sample` local workflow.
- `.cursor/skills/verify/spec-and-cli.md`: notes the new help/DX tests.

## 3. Tradeoffs

- **`start` is a thin alias, not a separate server mode.** Keeps one serving code path and avoids drift; the cost is `--help` has two similar topics (`start`, `serve`). Docs present `serve` as the lower-level command.
- **`quickstart` always rebuilds the Web UI (`build:web`).** Simple and deterministic, but adds ~30s on every invocation. After the first run, `bun run start` / `bun run start:sample` skip the build. A future `start` could detect a missing `apps/web/out` and print/execute the build only when needed.
- **Per-command help is a hand-written map.** No parser framework or dependency added, and existing output strings are preserved; the maintenance cost is keeping `help.ts` in sync with new flags. Tests assert every top-level command has a topic.
- **Help text is still English-only and CLI-oriented.** Jargon was reduced in the start path, but the full command inventory still exposes `Factory IR`, `Blueprint`, `gate`, `scorer`; glossing those is a larger docs/i18n effort.
- **Unknown flags are still silently accepted on many commands.** We did not add a global flag schema in this prototype to avoid breaking existing call sites/tests; the work-command path already rejects unknown flags and suggests `--help`.
- **Mockups are reconstructed, not captured live.** This sandbox intentionally forbids installing workspace dependencies or building Next.js, so evidence came from source output templates plus `/tmp` tooling (`bun` pure tests + resvg rasterization). CI should replace/augment with real terminal captures once available.
- **Docs mapping:** `package.json`, `apps/cli/src/`, and `deploy/docker/entrypoint.sh` changed; all mapped pages (`cli.mdx`, `quickstart.mdx`, `validation-and-inspection.mdx`, `contributing.mdx`) were updated.

## 4. Effort to ship

| Piece | Prototype status | Remaining effort to ship |
| --- | --- | --- |
| `deepfactory start` alias + missing-factory/Next-steps output | Implemented in `cli.ts` + entrypoint allowlist | Run `bun test` / `bun run verify` in CI; confirm entrypoint/help test passes (~0.5 day with full verification) |
| Per-command help topics | Implemented in `apps/cli/src/help.ts`, tested | Add topics for any new commands going forward (~done) |
| Typo suggestions / validate Next steps / doctor tips + Node check | Implemented | CI tests (~0.25 day) |
| Root scripts `quickstart`/`start`/`start:sample` | Implemented | Confirm `bun run quickstart` in a full checkout environment (~0.25 day); consider auto-build-only-if-missing script |
| Docs updates (README/quickstart/CLI/contributing/validation) | Implemented | Run `bun run docs:check` / `docs:changed` in CI |
| Guided `deepfactory init` / interactive setup wizard | Proposed only | ~2–3 days (templates, prompts, tests, docs) |
| Only-if-missing Web UI auto-build + `--open` browser launch | Proposed only | ~0.5–1 day |

**Total for this prototype:** roughly 1–1.5 engineer-days including CI verification. **Suggested follow-up slice:** another 2–3 days for `init` + smarter start.

## 5. Open questions

1. **Should `bun run quickstart` run `bun install` too?** Bun requires dependencies installed before running workspace imports; we kept `bun install` explicit. A shell wrapper could make clone → serve two commands, but hides install failures and network access.
2. **Should `start` default to `mock` explicitly, or keep `auto` (mock fallback when no provider keys)?** `auto` lets a user with saved provider keys run real agents immediately; `mock` is more deterministic for a first demo. `start:sample` pins mock today.
3. **Should `quickstart` build only when `apps/web/out` is missing?** Faster repeat runs; slightly more script logic to maintain cross-platform.
4. **Should unknown flags be rejected globally?** Safest UX improvement next, but needs a per-command allowed-flag map to avoid breaking existing invocations.
5. **Should `deepfactory init` scaffold a minimal factory or copy `examples/sample-factory`?** Scaffolding needs a template bundle inside the single-file binary; copying needs a decision on which workers are safe defaults.
6. **Should `start` open a browser automatically (`--open`)?** Nice locally, undesirable in headless/CI/SSH; opt-in flag seems right.
7. **Which help wording should be canonical for spec jargon?** For example "Factory IR" vs "resolved factory configuration" — should we normalize across help, docs, and Control Plane copy?

## 6. Verification performed on this branch

- `/tmp` Bun 1.5.0 (`bun test apps/cli/test/help.test.ts`): **6 pass / 0 fail** (help rendering, topic resolution, typo suggestions, every top-level command has a topic).
- `/tmp` Bun `bun build --no-bundle` transpile checks: `apps/cli/src/help.ts`, `apps/cli/src/cli.ts`, `apps/cli/test/dx-cli.test.ts` all pass syntax/transpile.
- Re-read diff: no import-rule violations (`apps/cli` only; new CLI module imports only `./names.ts`), no new runtime dependencies, no barrel files, no `node_modules` or build output in `/workspace`.
- **Not run (sandbox constraint: no workspace dependency install / Next.js build):** `bun install`, `bun test` full suite, `bun run typecheck`, `bun run build:web`, `bun run verify`, `bun run docs:check`, and the newly added integration test `apps/cli/test/dx-cli.test.ts`. CI must run these before merge; the mockups/SVGs are explicitly labelled as reconstructed mockups, not captured runs.
