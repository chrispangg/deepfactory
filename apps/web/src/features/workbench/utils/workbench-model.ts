/**
 * Prototype data for ticket T3 — Run workbench unification.
 *
 * This is deliberately a pure, self-contained view model: the workbench screen can later be
 * backed by the existing chat/source data without changing its layout or interactions.
 */

export const SCENARIO_KEYS = ["running", "gate", "done", "failed"] as const;

export type ScenarioKey = (typeof SCENARIO_KEYS)[number];

export function isScenarioKey(value: string | null | undefined): value is ScenarioKey {
  return value !== null && value !== undefined && (SCENARIO_KEYS as readonly string[]).includes(value);
}

export type StepStatus = "done" | "active" | "waiting" | "failed" | "upcoming";

export interface TimelineStep {
  id: string;
  label: string;
  detail: string;
  status: StepStatus;
  meta?: string;
}

export type ActivityKind = "user" | "agent" | "tool" | "system" | "error";

export interface ActivityItem {
  id: string;
  kind: ActivityKind;
  title?: string;
  body?: string;
  meta?: string;
  /** Folded tool or verification detail, shown on demand. */
  details?: string[];
}

export type DiffLineKind = "context" | "add" | "del";

export interface DiffLine {
  kind: DiffLineKind;
  /** Line number in the new file, or in the old file for a deletion. */
  no?: number;
  text: string;
}

export type FileStatus = "modified" | "added" | "deleted";

export interface WorkbenchFile {
  path: string;
  status: FileStatus;
  /** Open the diff preview by default in the simple view. */
  preview?: boolean;
  lines: DiffLine[];
}

export interface GateAction {
  stage: string;
  question: string;
  detail: string;
  approveLabel: string;
  reviseLabel: string;
  hint: string;
}

export interface PullRequestInfo {
  number: number;
  title: string;
  state: "draft" | "ready";
  branch: string;
  url: string;
  summary: string;
  checks: string;
}

export interface RunError {
  title: string;
  message: string;
  hint: string;
}

export interface AdvancedDetails {
  runId: string;
  step: string;
  sessions: string[];
  sandbox: string;
  factorySource: string;
  startedAt: string;
  tokens: string;
  cost: string;
  factoryHref: string;
}

export interface RunScenario {
  key: ScenarioKey;
  stateLabel: string;
  statusTone: "working" | "signal" | "ok" | "fail";
  title: string;
  prompt: string;
  repo: string;
  branch: string;
  agent: string;
  model: string;
  elapsed: string;
  timeline: TimelineStep[];
  activity: ActivityItem[];
  live?: string;
  logs: string[];
  changes: WorkbenchFile[];
  gate?: GateAction;
  pullRequest?: PullRequestInfo;
  error?: RunError;
  advanced: AdvancedDetails;
}

const VERIFY_FILE: WorkbenchFile = {
  path: "src/webhooks/verify.ts",
  status: "modified",
  preview: true,
  lines: [
    { kind: "context", no: 18, text: "export function verifySignature(" },
    { kind: "context", no: 19, text: "  rawBody: string," },
    { kind: "context", no: 20, text: "  signature: string | undefined," },
    { kind: "context", no: 21, text: "  secret: string," },
    { kind: "context", no: 22, text: "): boolean {" },
    { kind: "del", no: 23, text: "  if (!signature) return false;" },
    { kind: "add", no: 23, text: "  if (!signature) return false;" },
    { kind: "add", no: 24, text: "  const timestamp = readTimestamp(signature);" },
    { kind: "add", no: 25, text: "  if (!timestamp || Math.abs(Date.now() - timestamp) > MAX_AGE_MS) {" },
    { kind: "add", no: 26, text: "    return false;" },
    { kind: "add", no: 27, text: "  }" },
    { kind: "add", no: 28, text: "  const nonce = readNonce(signature);" },
    { kind: "add", no: 29, text: "  if (!nonce || replayCache.has(nonce)) return false;" },
    { kind: "context", no: 30, text: "  const expected = hmac(rawBody, secret);" },
    { kind: "del", no: 31, text: "  return timingSafeEqual(expected, signature);" },
    { kind: "add", no: 31, text: "  const valid = timingSafeEqual(expected, signature);" },
    { kind: "add", no: 32, text: "  if (valid) replayCache.add(nonce, timestamp);" },
    { kind: "add", no: 33, text: "  return valid;" },
    { kind: "context", no: 34, text: "}" },
  ],
};

const VERIFY_TEST_FILE: WorkbenchFile = {
  path: "test/webhooks/verify.test.ts",
  status: "added",
  lines: [
    { kind: "add", no: 1, text: 'import { describe, expect, test } from "bun:test";' },
    { kind: "add", no: 2, text: 'import { verifySignature } from "../src/webhooks/verify";' },
    { kind: "add", no: 3, text: "" },
    { kind: "add", no: 4, text: 'test("rejects signatures older than five minutes", () => {' },
    { kind: "add", no: 5, text: "  const stale = sign(payload, secret, { at: Date.now() - 6 * 60_000 });" },
    { kind: "add", no: 6, text: "  expect(verifySignature(payload, stale, secret)).toBe(false);" },
    { kind: "add", no: 7, text: "});" },
    { kind: "add", no: 8, text: "" },
    { kind: "add", no: 9, text: 'test("rejects a replayed nonce", () => {' },
    { kind: "add", no: 10, text: '  const fresh = sign(payload, secret, { nonce: "n-1" });' },
    { kind: "add", no: 11, text: "  expect(verifySignature(payload, fresh, secret)).toBe(true);" },
    { kind: "add", no: 12, text: "  expect(verifySignature(payload, fresh, secret)).toBe(false);" },
    { kind: "add", no: 13, text: "});" },
  ],
};

const DOCS_FILE: WorkbenchFile = {
  path: "docs/webhooks.md",
  status: "modified",
  lines: [
    { kind: "context", no: 14, text: "Webhook requests are verified before they are queued." },
    { kind: "del", no: 15, text: "The signature header is checked with HMAC-SHA256." },
    { kind: "add", no: 15, text: "The signature header is checked with HMAC-SHA256, a five-minute timestamp" },
    { kind: "add", no: 16, text: "window, and replay protection for seen nonces." },
  ],
};

const BASE_ACTIVITY: ActivityItem[] = [
  {
    id: "prompt",
    kind: "user",
    body: "Harden webhook signature verification with replay protection and add regression tests.",
    meta: "Started 3m ago",
  },
  {
    id: "plan",
    kind: "agent",
    body: "I found two gaps in `src/webhooks/verify.ts`: signatures have no timestamp window, and replayed nonces are accepted. I'm adding a five-minute window with a bounded nonce cache, then covering both cases with tests.",
    meta: "Plan",
  },
  {
    id: "inspect",
    kind: "tool",
    title: "Read 4 files, searched 2 patterns",
    meta: "6 steps",
    details: [
      "Read src/webhooks/verify.ts",
      "Read src/webhooks/ingest.ts",
      "Read test/webhooks/verify.test.ts",
      "Read package.json",
      "Grep nonce in src/webhooks",
      "Grep createHmac in src/webhooks",
    ],
  },
];

const BASE_ADVANCED: AdvancedDetails = {
  runId: "run_7c41e9",
  step: "Build",
  sessions: ["Builder · Codex", "Reviewer · Claude Code"],
  sandbox: "docker · local",
  factorySource: "server factory · blueprint v3",
  startedAt: "Today, 09:41",
  tokens: "118,400",
  cost: "$0.42",
  factoryHref: "/settings/admin/factory?view=files",
};

const RUNNING_CHANGES = [VERIFY_FILE, VERIFY_TEST_FILE];

export const SCENARIOS: Record<ScenarioKey, RunScenario> = {
  running: {
    key: "running",
    stateLabel: "Running",
    statusTone: "working",
    title: "Harden webhook signature verification",
    prompt: "Harden webhook signature verification with replay protection and add regression tests.",
    repo: "acme-eng/payments-api",
    branch: "fix/webhook-signature-replay",
    agent: "Codex",
    model: "gpt-5.2-codex",
    elapsed: "3m 08s",
    timeline: [
      { id: "plan", label: "Plan", detail: "Scoped the verifier and test gaps", status: "done", meta: "42s" },
      { id: "build", label: "Build", detail: "Editing src/webhooks/verify.ts", status: "active", meta: "2m 26s" },
      { id: "review", label: "Review", detail: "Approval gate comes next", status: "upcoming" },
      { id: "deliver", label: "Deliver", detail: "Draft PR", status: "upcoming" },
    ],
    activity: [
      ...BASE_ACTIVITY,
      {
        id: "edit-verify",
        kind: "tool",
        title: "Edited src/webhooks/verify.ts",
        meta: "10 added, 2 removed",
        details: ["Added timestamp window check", "Added bounded nonce cache"],
      },
      {
        id: "progress",
        kind: "agent",
        body: "Timestamp validation is in place. I'm writing regression tests for stale signatures and replayed nonces, then I'll run the suite.",
        meta: "Now",
      },
    ],
    live: "Writing tests and running the suite…",
    logs: [
      "[09:41:02] run started · worker=builder · harness=codex",
      "[09:41:04] sandbox ready · repo=acme-eng/payments-api",
      "[09:41:31] tool Read src/webhooks/verify.ts",
      "[09:42:18] tool Edit src/webhooks/verify.ts (+10 -2)",
      "[09:43:40] tool Write test/webhooks/verify.test.ts",
      "[09:44:02] tool Bash bun test test/webhooks/verify.test.ts",
      "[09:44:05] ...waiting for test output",
    ],
    changes: RUNNING_CHANGES,
    advanced: {
      ...BASE_ADVANCED,
      runId: "run_7c41e9",
      step: "Build",
      sessions: ["Builder · Codex (active)"],
      tokens: "118,400",
      cost: "$0.42",
    },
  },
  gate: {
    key: "gate",
    stateLabel: "Waiting for you",
    statusTone: "signal",
    title: "Harden webhook signature verification",
    prompt: "Harden webhook signature verification with replay protection and add regression tests.",
    repo: "acme-eng/payments-api",
    branch: "fix/webhook-signature-replay",
    agent: "Codex",
    model: "gpt-5.2-codex",
    elapsed: "4m 12s",
    timeline: [
      { id: "plan", label: "Plan", detail: "Scoped the verifier and test gaps", status: "done", meta: "42s" },
      { id: "build", label: "Build", detail: "Implemented and tested", status: "done", meta: "3m 10s" },
      { id: "review", label: "Review", detail: "Waiting for your approval", status: "waiting", meta: "2m ago" },
      { id: "deliver", label: "Deliver", detail: "Draft PR after approval", status: "upcoming" },
    ],
    activity: [
      ...BASE_ACTIVITY,
      {
        id: "summary",
        kind: "agent",
        body: "Implemented a five-minute timestamp window and a bounded replay cache in `src/webhooks/verify.ts`. Added tests for stale signatures, replayed nonces, and malformed headers. All 18 tests pass.",
        meta: "Build complete",
      },
      {
        id: "checks",
        kind: "tool",
        title: "Ran checks — 18 tests passing",
        meta: "4 steps",
        details: [
          "bun test test/webhooks/verify.test.ts — 18 pass",
          "bun run typecheck — clean",
          "git diff --stat — 3 files changed",
        ],
      },
      {
        id: "gate-open",
        kind: "system",
        body: "Review requested. Approve to open the draft pull request, or send a note to send this step back.",
        meta: "2m ago",
      },
    ],
    logs: [
      "[09:41:02] run started · worker=builder · harness=codex",
      "[09:44:58] tool Edit src/webhooks/verify.ts (+10 -2)",
      "[09:45:16] tool Write test/webhooks/verify.test.ts",
      "[09:45:22] tool Edit docs/webhooks.md (+2 -1)",
      "[09:45:30] tool Bash bun test test/webhooks/verify.test.ts",
      "[09:45:34] 18 pass · 0 fail",
      "[09:45:36] tool Bash bun run typecheck",
      "[09:45:39] typecheck clean",
      "[09:45:41] gate opened · review · waiting for human",
    ],
    changes: [VERIFY_FILE, VERIFY_TEST_FILE, DOCS_FILE],
    gate: {
      stage: "Review",
      question: "Approve this change before opening the pull request?",
      detail: "The verifier now checks a five-minute timestamp window and replay nonces. 3 files changed, 18 tests pass.",
      approveLabel: "Approve & open PR",
      reviseLabel: "Request changes",
      hint: "Request changes sends your note back to Build. Only this step re-runs.",
    },
    advanced: {
      ...BASE_ADVANCED,
      runId: "run_7c41e9",
      step: "Review",
      sessions: ["Builder · Codex (done)", "Reviewer · Claude Code (waiting)"],
      tokens: "184,900",
      cost: "$0.67",
    },
  },
  done: {
    key: "done",
    stateLabel: "Done",
    statusTone: "ok",
    title: "Harden webhook signature verification",
    prompt: "Harden webhook signature verification with replay protection and add regression tests.",
    repo: "acme-eng/payments-api",
    branch: "fix/webhook-signature-replay",
    agent: "Codex",
    model: "gpt-5.2-codex",
    elapsed: "4m 41s",
    timeline: [
      { id: "plan", label: "Plan", detail: "Scoped the verifier and test gaps", status: "done", meta: "42s" },
      { id: "build", label: "Build", detail: "Implemented and tested", status: "done", meta: "3m 10s" },
      { id: "review", label: "Review", detail: "Approved by you", status: "done", meta: "42s" },
      { id: "deliver", label: "Deliver", detail: "Draft PR #142 opened", status: "done", meta: "7s" },
    ],
    activity: [
      ...BASE_ACTIVITY,
      {
        id: "summary",
        kind: "agent",
        body: "Implemented a five-minute timestamp window and a bounded replay cache in `src/webhooks/verify.ts`. Added tests for stale signatures, replayed nonces, and malformed headers. All 18 tests pass.",
        meta: "Build complete",
      },
      {
        id: "checks",
        kind: "tool",
        title: "Ran checks — 18 tests passing",
        meta: "4 steps",
        details: [
          "bun test test/webhooks/verify.test.ts — 18 pass",
          "bun run typecheck — clean",
          "git diff --stat — 3 files changed",
        ],
      },
      {
        id: "approved",
        kind: "system",
        body: "Approved by you. The pull request is ready for review.",
        meta: "40s ago",
      },
      {
        id: "pr-opened",
        kind: "agent",
        body: "Opened draft PR #142 on `fix/webhook-signature-replay`. The description includes the summary and test evidence.",
        meta: "Just now",
      },
    ],
    logs: [
      "[09:41:02] run started · worker=builder · harness=codex",
      "[09:44:58] tool Edit src/webhooks/verify.ts (+10 -2)",
      "[09:45:16] tool Write test/webhooks/verify.test.ts",
      "[09:45:22] tool Edit docs/webhooks.md (+2 -1)",
      "[09:45:34] 18 pass · 0 fail",
      "[09:45:39] typecheck clean",
      "[09:45:41] gate opened · review",
      "[09:50:09] gate answered · approved",
      "[09:50:14] committed changes · pushed fix/webhook-signature-replay",
      "[09:50:16] opened draft PR #142",
      "[09:50:18] run finished · succeeded",
    ],
    changes: [VERIFY_FILE, VERIFY_TEST_FILE, DOCS_FILE],
    pullRequest: {
      number: 142,
      title: "Harden webhook signature verification",
      state: "draft",
      branch: "fix/webhook-signature-replay",
      url: "https://github.com/acme-eng/payments-api/pull/142",
      summary:
        "Adds a five-minute timestamp window and replay protection for webhook signatures, with regression tests and updated docs.",
      checks: "18 tests passing · typecheck clean · 3 files changed",
    },
    advanced: {
      ...BASE_ADVANCED,
      runId: "run_7c41e9",
      step: "Deliver",
      sessions: ["Builder · Codex (done)", "Reviewer · Claude Code (done)"],
      tokens: "214,300",
      cost: "$0.79",
    },
  },
  failed: {
    key: "failed",
    stateLabel: "Failed",
    statusTone: "fail",
    title: "Harden webhook signature verification",
    prompt: "Harden webhook signature verification with replay protection and add regression tests.",
    repo: "acme-eng/payments-api",
    branch: "fix/webhook-signature-replay",
    agent: "Codex",
    model: "gpt-5.2-codex",
    elapsed: "3m 54s",
    timeline: [
      { id: "plan", label: "Plan", detail: "Scoped the verifier and test gaps", status: "done", meta: "42s" },
      { id: "build", label: "Build", detail: "Tests failed after implementation", status: "failed", meta: "3m 12s" },
      { id: "review", label: "Review", detail: "Not reached", status: "upcoming" },
      { id: "deliver", label: "Deliver", detail: "Not reached", status: "upcoming" },
    ],
    activity: [
      ...BASE_ACTIVITY,
      {
        id: "summary",
        kind: "agent",
        body: "I updated `src/webhooks/verify.ts` and added regression tests, but the suite is failing in `test/webhooks/verify.test.ts`.",
        meta: "Build",
      },
      {
        id: "failed-checks",
        kind: "tool",
        title: "Ran bun test — 2 failed",
        meta: "3 steps",
        details: [
          "bun test test/webhooks/verify.test.ts — 16 pass, 2 fail",
          "Expired signature test: expected 401, received 200",
          "Replay test: second request was accepted",
        ],
      },
      {
        id: "error",
        kind: "error",
        title: "Command failed: bun test exited 1",
        body: "The timestamp check compares against the signing timestamp in milliseconds, but the header carries seconds. The replay test also expects a prior valid call to fill the cache.",
        meta: "Just now",
      },
    ],
    logs: [
      "[09:41:02] run started · worker=builder · harness=codex",
      "[09:44:58] tool Edit src/webhooks/verify.ts (+10 -2)",
      "[09:45:16] tool Write test/webhooks/verify.test.ts",
      "[09:45:22] tool Edit docs/webhooks.md (+2 -1)",
      "[09:45:30] tool Bash bun test test/webhooks/verify.test.ts",
      "[09:45:33] FAIL test/webhooks/verify.test.ts",
      "[09:45:33]   rejects signatures older than five minutes",
      "[09:45:33]     Expected: 401 · Received: 200",
      "[09:45:33]   rejects a replayed nonce",
      "[09:45:33]     16 pass · 2 fail",
      "[09:45:35] run failed · tests failed",
    ],
    changes: [VERIFY_FILE, VERIFY_TEST_FILE, DOCS_FILE],
    error: {
      title: "Tests failed after implementation",
      message:
        "The timestamp check compares milliseconds with the header's seconds value, so stale signatures are still accepted. Two tests in test/webhooks/verify.test.ts fail.",
      hint: "Your file changes are preserved. Try again to retry Build, or send a note to the agent.",
    },
    advanced: {
      ...BASE_ADVANCED,
      runId: "run_7c41e9",
      step: "Build",
      sessions: ["Builder · Codex (failed)"],
      tokens: "162,700",
      cost: "$0.58",
    },
  },
};

export function diffLineClass(kind: DiffLineKind): string {
  if (kind === "add") return "bg-diff-add-bg text-diff-add-fg";
  if (kind === "del") return "bg-diff-del-bg text-diff-del-fg";
  return "text-muted-foreground";
}

export function diffLineSign(kind: DiffLineKind): string {
  if (kind === "add") return "+";
  if (kind === "del") return "−";
  return " ";
}

export interface ChangeTotals {
  files: number;
  additions: number;
  deletions: number;
}

export function countScenarioChanges(files: WorkbenchFile[]): ChangeTotals {
  return files.reduce<ChangeTotals>(
    (totals, file) => {
      for (const line of file.lines) {
        if (line.kind === "add") totals.additions += 1;
        else if (line.kind === "del") totals.deletions += 1;
      }
      return { ...totals, files: totals.files + 1 };
    },
    { files: 0, additions: 0, deletions: 0 },
  );
}
