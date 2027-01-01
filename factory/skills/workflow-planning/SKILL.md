---
name: workflow-planning
description: Plan and write deterministic dynamic workflow strategy scripts for standalone foreman Agent Runs.
---
# Workflow Planning

Use this skill when you are the top-level **standalone Agent Run** `foreman` and a task benefits from fan-out, independent verification, classification, or a bounded fix-until-pass loop. For small or single-step work, use normal tools instead.

## Script API Recap

A `run_workflow` plan has `{ workers, code, args?, limits? }`. `code` is the body of an async function (`async function (globals) { ... }`) with top-level `await` and `return` allowed. Its return value must be JSON-serializable and is stored as the job result.

| Global | What it does |
| --- | --- |
| `args` | Deep-frozen copy of the plan's `args` (default `{}`). |
| `await agent({ worker, prompt, title?, schema?, changes?, timeoutSec? })` | Spawns one separate child Agent Run. Resolves to parsed JSON when `schema` is set, otherwise the child's final summary string. Throws on child failure, schema exhaustion, or apply conflict. |
| `await parallel(tasks)` | Awaits `agent()` promises or zero-arg functions in parallel; resolves in input order, rejects on the first rejection. |
| `await pipeline(items, fn)` | Runs `fn(item, index)` over items with the job's bounded concurrency (`maxParallel`), preserves input order. |
| `phase(title)` | Adds a progress phase marker to the job. |
| `log(message)` | Adds a progress log line to the job (not returned to your context except in summaries). |

## Rules

- **Bound every fan-out and loop.** Respect `limits.maxAgents` / `limits.maxParallel` and the server caps (defaults: 12 workers/plan, 50 steps, 50 child runs/root, 4 parallel, 8 plans/root). Keep prompts focused and return compact JSON.
- **No recursion.** Dynamic workers are leaves: they cannot spawn child runs, subagents, or workflows. Do not ask them to.
- **Deterministic script only.** No `Date`, `new Date()`, `Math.random`, `import()`, `require`, `process`, `fetch`, filesystem, shell, timers, or `console`; use `log()`. `parallel`/`pipeline` preserve input order.
- **Write only what the job needs.** Define 1–4 focused workers with narrow `systemPrompt`s. Read-only workers use `role: "review" | "verify" | "research"` and `applyChanges: false`. Implementers use `role: "implement"` with `applyChanges: true` only when their edits should land in the root PR.
- **Parallel read-only, serialized applies.** Fan out reviews/research with `parallel` or `pipeline`. Never run `changes: "apply"` steps in parallel; apply steps are serialized by ordinal, and conflicting edits fail the step.
- **Schema for branching.** Pass a JSON Schema (`draft 2020-12`) as `schema` when the script needs to filter, count, or branch on structured results. Keep schemas small and require only fields you use. Without `schema`, `agent()` returns the summary string.
- **Return JSON.** Return a small summary object (findings, verdicts, applied files, counts); catch recoverable step errors when you want the job to continue.
- **After `run_workflow`:** call `wait_for_workflow` until terminal, inspect step results/errors and child runs, then either finish with the normal handoff/PR summary or submit a revised plan (a new job/plan revision).

## Templates

### 1. Fan-out review → synthesize

```js
phase("fan-out review");
const files = args.files;
const reviews = [];
for (let i = 0; i < files.length; i += 4) {
  const batch = files.slice(i, i + 4);
  const results = await parallel(
    batch.map((file, j) =>
      agent({
        worker: "reviewer",
        title: `Review ${file}`,
        prompt: `Review ${file} for correctness, security and missing tests. Return findings with file, line, severity and summary.`,
        schema: {
          type: "object",
          required: ["findings"],
          properties: {
            findings: {
              type: "array",
              items: {
                type: "object",
                required: ["file", "severity", "summary"],
                properties: {
                  file: { type: "string" },
                  line: { type: "integer" },
                  severity: { type: "string", enum: ["low", "medium", "high"] },
                  summary: { type: "string" },
                },
              },
            },
          },
        },
      }),
    ),
  );
  reviews.push(...results.flatMap((r) => r.findings));
}
phase("synthesize");
log(`Collected ${reviews.length} findings.`);
const summary = await agent({
  worker: "synthesizer",
  title: "Synthesize review findings",
  prompt: `Deduplicate and rank these findings for the foreman:\n${JSON.stringify(reviews)}`,
});
return { findings: reviews, synthesis: summary };
```

### 2. Adversarial verification (findings → independent verifiers → filter confirmed)

```js
phase("verify findings");
const findings = args.findings;
const verified = await pipeline(findings, async (finding, index) => {
  try {
    const verdict = await agent({
      worker: "verifier",
      title: `Verify finding ${index + 1}`,
      prompt: `Independently confirm or refute this finding with file evidence and, when possible, a failing test. Do not assume it is true.\n${JSON.stringify(finding)}`,
      schema: {
        type: "object",
        required: ["confirmed", "evidence"],
        properties: {
          confirmed: { type: "boolean" },
          evidence: { type: "string" },
          suggestedFix: { type: "string" },
        },
      },
    });
    return { ...finding, ...verdict };
  } catch (error) {
    return { ...finding, confirmed: false, evidence: `verifier failed: ${String(error)}` };
  }
});
const confirmed = verified.filter((item) => item.confirmed);
log(`${confirmed.length} of ${verified.length} findings confirmed.`);
return { confirmed, rejected: verified.filter((item) => !item.confirmed) };
```

### 3. Classify-and-act (triage items → specialist workers)

```js
phase("classify");
const items = args.items;
const classified = await parallel(
  items.map((item) =>
    agent({
      worker: "classifier",
      title: "Classify item",
      prompt: `Classify this item as "docs", "test", "bug" or "question" and give a one-line reason:\n${JSON.stringify(item)}`,
      schema: {
        type: "object",
        required: ["category", "reason"],
        properties: {
          category: { type: "string", enum: ["docs", "test", "bug", "question"] },
          reason: { type: "string" },
        },
      },
    }),
  ),
);
const actions = await parallel(
  classified.map((result, i) =>
    result.category === "bug"
      ? agent({
          worker: "fixer",
          title: `Fix ${items[i].title ?? `item ${i + 1}`}`,
          prompt: `Fix this bug in the root workspace and report what changed:\n${JSON.stringify(items[i])}\nWhy: ${result.reason}`,
          changes: "apply",
        })
      : agent({
          worker: "responder",
          title: `Handle ${items[i].title ?? `item ${i + 1}`}`,
          prompt: `Handle this "${result.category}" item. For questions, answer it; for docs/tests, report the proposed change without editing:\n${JSON.stringify(items[i])}`,
        }),
  ),
);
return { classified, actions };
```

### 4. Loop until a check passes, with a no-progress stop

```js
phase("fix until green");
const maxRounds = args.maxRounds ?? 3;
const rounds = [];
let lastFailure = "";
let passed = false;
for (let round = 1; round <= maxRounds; round += 1) {
  const check = await agent({
    worker: "checker",
    title: `Check round ${round}`,
    prompt: `Run the required check (${args.checkCommand ?? "the repo's test/typecheck command"}). Return whether it passed and the concrete failures.`,
    schema: {
      type: "object",
      required: ["passed", "failure"],
      properties: {
        passed: { type: "boolean" },
        failure: { type: "string" },
      },
    },
  });
  rounds.push({ round, passed: check.passed, failure: check.failure });
  if (check.passed) {
    passed = true;
    break;
  }
  if (check.failure === lastFailure) {
    log(`No progress after round ${round}; stopping.`);
    break;
  }
  lastFailure = check.failure;
  if (round === maxRounds) break;
  try {
    await agent({
      worker: "fixer",
      title: `Fix round ${round}`,
      prompt: `Fix the failure below in the root workspace. Change only what is needed.\n${check.failure}`,
      changes: "apply",
    });
  } catch (error) {
    log(`Fix round ${round} failed: ${String(error)}`);
    rounds.push({ round, fixError: String(error) });
    break;
  }
}
return { passed, rounds };
```

For the matching worker list: `reviewer`/`verifier`/`classifier`/`responder` as read-only (`applyChanges: false`) and `fixer` with `role: "implement"`, `applyChanges: true`; `checker` is read-only and uses `role: "verify"`.
