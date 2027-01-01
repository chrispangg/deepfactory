---
name: improve-software-architecture
description: "Run an A Philosophy of Software Design pass: find the single highest-impact architecture improvement in this repo and implement it."
disable-model-invocation: true
---

# Improve Software Architecture

Run one **strategic architecture pass** guided by John Ousterhout's *A Philosophy of Software Design*. The goal is **less complexity**: make the codebase easier to understand and cheaper to change. Do not produce a report and stop — pick the single highest-impact safe improvement, implement it, and verify it.

Use this when asked to improve architecture, or when a scheduled Blueprint Run invokes this skill. When running inside a Blueprint Run's implement stage, work autonomously: do not ask the user questions; deliver one scoped change for the reviewer stage.

## The lens

Complexity is anything that makes a system hard to understand or change. Judge every candidate by whether it reduces one of its symptoms — **change amplification**, **cognitive load**, or **unknown unknowns** — and by these principles:

- **Deep modules over shallow modules.** A module's interface should be small and simple while its implementation hides real behaviour. Apply the deletion test: deleting a shallow wrapper should remove no complexity; if complexity reappears across callers, the module earns its keep. Avoid *classitis* and pass-through layers.
- **Information hiding.** Hide design decisions inside a module. Watch for **information leakage** (one decision leaking through multiple interfaces), **temporal decomposition** (splitting modules by execution order instead of knowledge), and **overexposure**. Each layer should offer a different, simpler abstraction — not just forward arguments.
- **Pull complexity downward.** The module's author should absorb complexity; callers should not repeat error handling, normalization, or invariants.
- **Define errors out of existence.** Prefer designs where edge cases and error conditions disappear (normalization, idempotence, sensible defaults, masking) over proliferating special-case handlers and exception paths.
- **Reduce special cases and consistency gaps.** Special cases and inconsistent patterns are complexity magnets. Prefer one general mechanism with clear invariants.
- **Comments are design.** Comments should state non-obvious abstractions, invariants, and *why*; if a comment is hard to write, the abstraction may be wrong. Delete comments that merely restate code. Choose precise names; hard-to-name or hard-to-describe code is a design smell.
- **Strategic, not tactical programming.** Invest in clean design rather than quick patches, but stay grounded in real code and existing tests. Avoid speculative generality and new abstractions without a present caller.
- **Design twice.** For any non-trivial interface or module boundary, sketch two alternatives and choose the one with the smaller interface, more hidden detail, and better locality. Keep the design comparison in your notes.

## Process

### 1. Ground in the repository

Read `AGENTS.md`, `.cursor/skills/verify/SKILL.md` (and the matching feature file for the area), `GLOSSARY.md` / ADRs if present, and `package.json` scripts. Check `git status` and recent history (`git log --oneline -30`) to find hot spots — files changed often or recently are where complexity costs the most.

**Completion criterion:** you know the repo's invariants, docs mapping, verification commands, and 2–3 current hot spots.

### 2. Find candidates

Inspect the hot spots and their callers for concrete complexity, not style nits. Good hunting grounds:

- Interfaces that expose implementation details, enums/booleans/params that leak a decision, or callers that must coordinate steps the module should own.
- Pass-through methods/arguments, shallow wrappers, duplicated policy, copied error handling, or special cases that keep spreading.
- Hard-to-follow conditionals, temporal coupling, hidden global/state dependencies, or comments explaining what the code should have made obvious.
- Places where tests must reach past the public interface, or a concept requires bouncing between many small modules.
- Error handling that can be designed away instead of repeated at call sites.

List **3–5 concrete candidates** with `file:line` evidence, one or two sentences each. Reject anything that is only cosmetic naming/style, a speculative abstraction with no caller, a broad rewrite, a new dependency, feature work, or contradicts documented invariants/ADRs.

### 3. Pick the single highest-impact change

Score each candidate on:

- **Impact:** complexity removed (change amplification, cognitive load, unknown unknowns), call sites simplified, special cases eliminated, bug risk reduced.
- **Confidence:** can be proved by existing tests plus focused new tests; behavior preserved or intentionally and safely fixed.
- **Cost/risk:** files and lines touched, public API or migration impact. Prefer a change that fits one scoped PR and is reversible.

Pick the best impact-to-risk candidate. If the best idea is too large for one PR, implement its highest-value safe slice and record the rest as a follow-up. **If no candidate clears the bar, make no code change** and report why (do not churn the repo to look busy).

**Completion criterion:** one candidate selected with evidence, expected complexity reduction, and a one-paragraph implementation sketch.

### 4. Design twice, then implement

For a non-trivial interface, write down two short designs (interface + what is hidden) before coding; choose the simpler, deeper one.

Then implement tightly:

- Keep the diff scoped to the chosen improvement; no unrelated formatting/refactors.
- Preserve public behavior and compatibility unless the candidate explicitly and safely fixes a defect (add regression tests).
- Add or update tests that exercise the improvement through its interface; use existing test helpers.
- Honor every invariant in `AGENTS.md` and the matching `.cursor/skills/verify/` notes.
- Follow the docs-with-every-feature contract: update the mapped Fumadocs pages under `apps/web/content/docs/` (and `meta.json` for new pages) and any README/verify notes affected.
- Commit with DCO sign-off (`git commit -s`); in a Blueprint Run, do not push or merge — return the final summary/PR body using `.agents/skills/pr/SKILL.md` with before/after evidence (real command output or screenshots/diagram).

**Completion criterion:** the selected change is implemented, tests and docs are updated, and the change is no larger than needed to deliver the improvement.

### 5. Verify and report

Run the repository's real checks for the area plus the relevant full checks when feasible: `bun run typecheck`, targeted tests, `bun run build:web`/`build:cli` if touched, `bun run docs:check`, `bun run docs:changed`, `bun run imports:check`, and `bun run verify` when time allows. Report exact commands/output and any suites the sandbox could not run (for example Docker/PostgreSQL on ComputeSDK — say so explicitly for CI).

Confirm the change actually simplified the design: fewer special cases/pass-throughs/leaked details, smaller interfaces, or removed duplication — not complexity moved elsewhere.

Finish with:

```markdown
## Architecture improvement

**Principle:** <which A Philosophy of Software Design principle(s) and symptom(s) this addresses>
**Problem:** <evidence with file:line>
**Change:** <before -> after, files touched>
**Design tradeoff:** <alternative considered and why this one is deeper/simpler>
**Verification:** <exact commands and results; skipped suites>
**Follow-ups:** <larger opportunities or "none">
```

## Red lines

- One scoped improvement per run; never bundle multiple unrelated refactors.
- Do not add speculative abstractions, new dependencies, feature flags, or config without a present caller and documented need.
- Do not break protected invariants or backwards-compatibility behavior documented in `AGENTS.md`.
- Do not "improve" by merely moving code between files or renaming symbols; prove the interface or dependency structure got simpler.
- If no high-impact, safe, verifiable improvement exists, report that and leave the repo unchanged.
