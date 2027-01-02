import type {
  AuditEvent,
  BenchmarksResponse,
  EnrichedGate,
  EventRecord,
  FactoryFilesResponse,
  FactoryResponse,
  GateRecord,
  HealthResponse,
  InlineSubagentRecord,
  OnboardingStatus,
  LibraryDocumentContentResponse,
  LibraryDocumentRecord,
  LibraryDocumentRevisionRecord,
  TaskRecord,
  ProviderModelsResponse,
  ProvidersListResponse,
  RepoSecretsListResponse,
  RunDetailResponse,
  RunDiffResponse,
  RunFactoryResponse,
  RunFilesResponse,
  RunMailboxMessage,
  RunMessageRecord,
  RunRecord,
  RunSummary,
  RunSnapshotFileEntry,
  ScoreRecord,
  ScoresResponse,
  SpendAnalyticsResponse,
  BlueprintRunDetailResponse,
  BlueprintRunListItem,
  BlueprintRunSessionSummary,
  WebhookDeliveriesResponse,
  FactoryDetailResponse,
  FactoryMessageRecord,
  FactorySummaryItem,
  OrganizationRecord,
  TeamRecord,
  NotificationDelivery,
  NotificationSubscription,
  WorkflowJobRecord,
  BudgetSettingsResponse,
} from "@/types/api";

export const SAMPLE_MODE_WRITE_NOTICE =
  "Sample Data Preview is read-only. Self-host DeepFactory (`deepfactory serve`) to run live agents, answer gates, or manage repo secrets.";

/** Sample runs that finished by this time show in Done rather than Needs you. */
export const SAMPLE_OPENED_BASELINE = "2026-12-22T00:00:00.000Z";

export const SAMPLE_HEALTH: HealthResponse = {
  ok: true,
  factoryName: "acme-engineering",
  schemaVersion: "0.2.0",
  authEnabled: false,
  counts: {
    workers: 3,
    runners: 2,
    stages: 4,
    scorers: 3,
  },
  runtime: {
    state: "postgres",
    artifacts: "azure-blob",
    secrets: "env",
    sandbox: "docker",
    harnesses: ["claude-code", "codex", "opencode", "gemini-cli", "pi", "mock"],
  },
};

export const SAMPLE_FACTORY: FactoryResponse = {
  factory: {
    name: "acme-engineering",
    schemaVersion: "0.2.0",
    description:
      "Reference Open Factory Spec v0.2.0 software factory demonstrating Cloud Agent Runs, Blueprints, Human Gates, Scorers, and Benchmarks.",
    foreman: "foreman",
    repositories: [
      { codeForge: "github", owner: "acme-eng", name: "payments-api", deferred: true },
      { codeForge: "github", owner: "acme-eng", name: "storefront", deferred: true },
      { codeForge: "github", owner: "acme-eng", name: "infra-terraform", deferred: true },
    ],
    runners: {
      "linux-standard": {
        name: "linux-standard",
        os: "linux",
        arch: "x86_64",
        runnerHash: "sha256:9d4a7c1f82b0",
      },
      "linux-arm64": {
        name: "linux-arm64",
        os: "linux",
        arch: "arm64",
        runnerHash: "sha256:3e81b4a0c19d",
      },
    },
    workers: {
      foreman: {
        name: "foreman",
        role: "orchestrator",
        runner: "linux-standard",
        secrets: ["GITHUB_TOKEN"],
        mcpServers: { linear: { url: "https://mcp.linear.app/sse" } },
        skills: [
          { name: "release-handoff", scope: "factory" },
          { name: "pr-review-checklist", scope: "factory" },
        ],
        execution: {
          kind: "harness",
          harness: {
            type: "claude-code",
            model: "claude-sonnet-4-6",
            reasoningLevel: "medium",
          },
        },
      },
      "task-worker": {
        name: "task-worker",
        role: "architect",
        runner: "linux-standard",
        secrets: ["NPM_READ_TOKEN"],
        mcpServers: { linear: { url: "https://mcp.linear.app/sse" } },
        skills: [{ name: "rfc-authoring", scope: "factory" }],
        execution: {
          kind: "harness",
          harness: {
            type: "claude-code",
            model: "claude-sonnet-4-6",
            reasoningLevel: "high",
          },
        },
      },
      implementer: {
        name: "implementer",
        role: "engineer",
        runner: "linux-standard",
        secrets: ["NPM_READ_TOKEN", "GITHUB_TOKEN"],
        mcpServers: {},
        skills: [
          { name: "tdd-verification", scope: "factory" },
          { name: "migration-safety", scope: "factory" },
        ],
        execution: {
          kind: "harness",
          harness: {
            type: "codex",
            model: "gpt-5-codex",
            reasoningLevel: "medium",
          },
        },
      },
    },
    scorers: {
      "implementation-code-quality": {
        name: "Implementation Code Quality",
        slug: "implementation-code-quality",
        passingScore: 0.8,
        samplingRate: 1,
        model: "claude-haiku-4-5",
      },
      "spec-completeness": {
        name: "Spec Completeness",
        slug: "spec-completeness",
        passingScore: 0.85,
        samplingRate: 1,
        model: "claude-haiku-4-5",
      },
      "security-guardrail-audit": {
        name: "Security Guardrail Audit",
        slug: "security-guardrail-audit",
        passingScore: 0.9,
        samplingRate: 0.5,
        model: "claude-sonnet-4-6",
      },
    },
  },
  blueprintGraph: {
    rootWorker: "foreman",
    nodes: [
      { id: "__start__", label: "Start", kind: "start", scopePath: [], gates: [] },
      {
        id: "triage",
        label: "triage",
        kind: "leaf",
        worker: "task-worker",
        scopePath: [],
        gates: [],
        prompt: "Research the incoming task, inspect affected repositories, and classify scope.",
        outputs: "Scope assessment, affected repositories, and whether a technical spec is needed.",
      },
      {
        id: "spec",
        label: "spec",
        kind: "leaf",
        worker: "task-worker",
        scopePath: [],
        gates: [
          {
            name: "schema_signoff",
            when: "The proposed change modifies a database schema or public API contract.",
            prompt:
              "Review the technical specification and confirm whether the schema or API change is safe to build.",
            outputs: "'approved' to proceed to implementation, or 'revise' with requested feedback.",
          },
        ],
        prompt: "Produce a concise technical specification, migration rollback plan, and test matrix.",
        promptFile: "stages/spec.md",
        outputs: "Technical specification summary and verification plan.",
      },
      {
        id: "implement",
        label: "implement",
        kind: "leaf",
        worker: "implementer",
        scopePath: [],
        gates: [],
        inputs: "Triage findings and approved technical specification (if one was produced).",
        outputs: "Pull request URL and passing test verification output.",
        prompt:
          "Implement the requested change, run tests and linters, and open a pull request with verification evidence.",
      },
      {
        id: "handoff",
        label: "handoff",
        kind: "leaf",
        worker: "foreman",
        scopePath: [],
        gates: [],
        prompt: "Summarize the outcome clearly and link all pull requests or artifacts.",
      },
      { id: "__end__", label: "End", kind: "end", scopePath: [], gates: [] },
    ],
    edges: [
      { id: "e-start-triage", source: "__start__", target: "triage", conditional: false },
      {
        id: "e-triage-spec",
        source: "triage",
        target: "spec",
        when: "A spec is needed, or the change spans multiple services or modifies a schema.",
        conditional: true,
      },
      {
        id: "e-triage-implement",
        source: "triage",
        target: "implement",
        when: "Well-defined single-service change with no schema or public API changes.",
        conditional: true,
      },
      {
        id: "e-triage-handoff",
        source: "triage",
        target: "handoff",
        when: "Simple question or unclear ask that should be answered directly.",
        conditional: true,
      },
      {
        id: "e-spec-implement",
        source: "spec",
        target: "implement",
        when: "The spec is approved and ready to build.",
        conditional: true,
      },
      {
        id: "e-spec-revise",
        source: "spec",
        target: "spec",
        when: "The gate or requester returned 'revise' with feedback.",
        conditional: true,
      },
      { id: "e-implement-handoff", source: "implement", target: "handoff", conditional: false },
      { id: "e-handoff-end", source: "handoff", target: "__end__", conditional: false },
    ],
  },
};

const GATE_OPEN_SCHEMA: GateRecord = {
  id: "gate_01j9schema_signoff",
  blueprintRunId: "task_01j9spec_checkout",
  runId: "run_01j9spec_002",
  stageName: "spec",
  gateName: "schema_signoff",
  prompt:
    "Approve adding `idempotency_keys` and `webhook_retry_ledger` tables (with composite unique index on `(provider, delivery_id)` and 30-day TTL retention job) to `payments-api`?",
  expectedOutputs: "'approved' to proceed to implementation, or 'revise' with requested feedback.",
  status: "open",
  checkpointKey: "chk_spec_checkout_v1",
  createdAt: "2026-12-22T21:42:00.000Z",
};

const GATE_ANSWERED_OAUTH: GateRecord = {
  id: "gate_01j9oauth_signoff",
  blueprintRunId: "task_01j9done_oauth",
  runId: "run_01j9oauth_spec",
  stageName: "spec",
  gateName: "schema_signoff",
  prompt:
    "Confirm rotating OAuth PKCE state into encrypted HttpOnly `sf_pkce_state` cookies with `SameSite=Lax` and 10-minute expiry.",
  expectedOutputs: "'approved' to proceed to implementation, or 'revise' with requested feedback.",
  status: "answered",
  checkpointKey: "chk_spec_oauth_v2",
  responseAnswer: "approved",
  responseNote: "Verified rollback compatibility with active storefront sessions.",
  answeredBy: "maya.chen@acme.dev",
  createdAt: "2026-12-22T17:10:00.000Z",
  answeredAt: "2026-12-22T17:18:00.000Z",
};

const GATE_ANSWERED_EGRESS: GateRecord = {
  id: "gate_01j9egress_review",
  blueprintRunId: "task_01j9run_egress",
  runId: "run_01j9egress_spec",
  stageName: "spec",
  gateName: "schema_signoff",
  prompt:
    "Confirm emitting structured `egress_blocked` audit events into `run_events` with host redaction for non-allowlisted domains.",
  expectedOutputs: "'approved' to proceed to implementation, or 'revise' with requested feedback.",
  status: "answered",
  checkpointKey: "chk_spec_egress_v1",
  responseAnswer: "approved",
  responseNote: "Approved — keep query strings redacted before storing event payloads.",
  answeredBy: "alex.rivera@acme.dev",
  createdAt: "2026-12-22T20:05:00.000Z",
  answeredAt: "2026-12-22T20:11:00.000Z",
};

export const SAMPLE_OPEN_GATES: EnrichedGate[] = [
  {
    gate: GATE_OPEN_SCHEMA,
    taskPrompt: "Add idempotency keys and webhook retry ledger to checkout payments API",
    taskStatus: "waiting_on_gate",
    stageOutput:
      "Proposed migration 0014_idempotency_ledger.sql adds `idempotency_keys` (PK: key_hash) and `webhook_retry_ledger` with zero-downtime `CREATE INDEX CONCURRENTLY` and full down-migration script.",
  },
];

const ALL_SAMPLE_SCORES: Array<{ score: ScoreRecord; taskPrompt: string }> = [
  {
    score: {
      id: "scr_01j9oauth_quality",
      blueprintRunId: "task_01j9done_oauth",
      runId: "run_01j9cloud_001",
      stageName: "implement",
      scorerName: "Implementation Code Quality",
      label: "implementation-code-quality",
      score: 0.94,
      passed: true,
      rationale:
        "Clean constant-time state comparison, complete PKCE verifier unit tests, and zero regressions across 48 storefront auth tests.",
      modelUsed: "claude-haiku-4-5",
      createdAt: "2026-12-22T18:04:00.000Z",
    },
    taskPrompt: "Migrate storefront OAuth callback to PKCE with encrypted cookie state",
  },
  {
    score: {
      id: "scr_01j9oauth_sec",
      blueprintRunId: "task_01j9done_oauth",
      runId: "run_01j9cloud_001",
      stageName: "implement",
      scorerName: "Security Guardrail Audit",
      label: "security-guardrail-audit",
      score: 0.96,
      passed: true,
      rationale:
        "Verified HttpOnly, Secure, SameSite=Lax cookie flags, nonce uniqueness, and open-redirect rejection on returnTo URLs.",
      modelUsed: "claude-sonnet-4-6",
      createdAt: "2026-12-22T18:05:00.000Z",
    },
    taskPrompt: "Migrate storefront OAuth callback to PKCE with encrypted cookie state",
  },
  {
    score: {
      id: "scr_01j9spec_complete",
      blueprintRunId: "task_01j9spec_checkout",
      runId: "run_01j9spec_002",
      stageName: "spec",
      scorerName: "Spec Completeness",
      label: "spec-completeness",
      score: 0.91,
      passed: true,
      rationale:
        "Includes zero-downtime migration SQL, explicit rollback steps, dead-letter retry bounds, and integration test scenarios.",
      modelUsed: "claude-haiku-4-5",
      createdAt: "2026-12-22T21:41:30.000Z",
    },
    taskPrompt: "Add idempotency keys and webhook retry ledger to checkout payments API",
  },
  {
    score: {
      id: "scr_01j9stripe_fail",
      runId: "run_01j9cloud_004",
      scorerName: "Implementation Code Quality",
      label: "implementation-code-quality",
      score: 0.62,
      passed: false,
      rationale:
        "Retry backoff test flaked under simulated clock skew; missing assertion on idempotency replay status code 200 vs 409.",
      modelUsed: "claude-haiku-4-5",
      createdAt: "2026-12-22T16:40:00.000Z",
    },
    taskPrompt: "Harden Stripe invoice.payment_failed webhook deduplication",
  },
  {
    score: {
      id: "scr_01j9child_tests",
      runId: "run_01j9child_003",
      scorerName: "Implementation Code Quality",
      label: "implementation-code-quality",
      score: 0.92,
      passed: true,
      rationale:
        "Expanded EgressProxy unit suite with IPv6 loopback, wildcard subdomain, and CONNECT tunnel denial cases.",
      modelUsed: "claude-haiku-4-5",
      createdAt: "2026-12-22T21:19:00.000Z",
    },
    taskPrompt: "Write EgressProxy CONNECT denial & IPv6 regression tests",
  },
];

export const SAMPLE_SCORES: ScoresResponse = {
  scores: ALL_SAMPLE_SCORES,
  summary: {
    total: ALL_SAMPLE_SCORES.length,
    passed: ALL_SAMPLE_SCORES.filter((item) => item.score.passed).length,
    failed: ALL_SAMPLE_SCORES.filter((item) => !item.score.passed).length,
    passRate:
      ALL_SAMPLE_SCORES.filter((item) => item.score.passed).length / ALL_SAMPLE_SCORES.length,
    avgScore:
      ALL_SAMPLE_SCORES.reduce((sum, item) => sum + item.score.score, 0) /
      ALL_SAMPLE_SCORES.length,
  },
};

export const SAMPLE_CLOUD_RUNS: RunRecord[] = [
  {
    id: "run_01j9cloud_002",
    blueprintRunId: "task_01j9run_egress",
    scopePath: [],
    stageName: "implement",
    title: "Enforce EgressProxy domain allowlist telemetry in Docker sandbox",
    triggerSource: "blueprint",
    definitionName: "acme-engineering",
    workerName: "implementer",
    harnessType: "claude-code",
    harnessSessionId: "sess_cc_8f21a9",
    model: "claude-sonnet-4-6",
    reasoningLevel: "medium",
    runnerName: "linux-standard",
    sandboxTarget: "docker://deepfactory-runner:latest",
    repoSpec: {
      codeForge: "github",
      owner: "acme-eng",
      name: "payments-api",
      baseBranch: "main",
      workingBranch: "sf/egress-telemetry",
      autoCreatePr: true,
      prDraft: false,
    },
    workspaceSnapshotKey: "snap_01j9cloud_002_v2",
    gitOutcome: {
      baseSha: "a4d91c08ef42",
      headSha: "f28e71a9bc10",
      branchName: "sf/egress-telemetry",
      filesChanged: 6,
      insertions: 23,
      deletions: 11,
      pushed: false,
    },
    status: "running",
    usage: {
      inputTokens: 48200,
      outputTokens: 6940,
      cachedInputTokens: 29400,
      costUsd: 0.248,
    },
    createdAt: "2026-12-22T21:12:00.000Z",
    startedAt: "2026-12-22T21:12:08.000Z",
    updatedAt: "2026-12-22T21:54:00.000Z",
  },
  {
    id: "run_01j9spec_002",
    blueprintRunId: "task_01j9spec_checkout",
    scopePath: [],
    stageName: "spec",
    title: "Design idempotency keys & webhook retry ledger migration",
    triggerSource: "github-webhook",
    externalRef: "acme-eng/payments-api#412",
    definitionName: "acme-engineering",
    workerName: "task-worker",
    harnessType: "claude-code",
    harnessSessionId: "sess_cc_3c90e1",
    model: "claude-sonnet-4-6",
    reasoningLevel: "high",
    runnerName: "linux-standard",
    sandboxTarget: "docker://deepfactory-runner:latest",
    repoSpec: {
      codeForge: "github",
      owner: "acme-eng",
      name: "payments-api",
      baseBranch: "main",
      workingBranch: "sf/idempotency-spec",
    },
    workspaceSnapshotKey: "snap_01j9spec_002_v1",
    gitOutcome: {
      baseSha: "a4d91c08ef42",
      headSha: "c91b2201d4aa",
      branchName: "sf/idempotency-spec",
      filesChanged: 2,
      insertions: 0,
      deletions: 0,
      pushed: false,
    },
    status: "paused_on_gate",
    usage: {
      inputTokens: 34100,
      outputTokens: 5120,
      cachedInputTokens: 18500,
      costUsd: 0.179,
    },
    createdAt: "2026-12-22T21:35:00.000Z",
    startedAt: "2026-12-22T21:35:05.000Z",
    updatedAt: "2026-12-22T21:42:00.000Z",
  },
  {
    id: "run_01j9child_003",
    parentRunId: "run_01j9cloud_002",
    scopePath: [],
    title: "Write EgressProxy CONNECT denial & IPv6 regression tests",
    triggerSource: "mcp-child",
    definitionName: "acme-engineering",
    workerName: "implementer",
    harnessType: "codex",
    harnessSessionId: "sess_cdx_7b119d",
    model: "gpt-5-codex",
    reasoningLevel: "medium",
    runnerName: "linux-arm64",
    sandboxTarget: "docker://deepfactory-runner:arm64",
    repoSpec: {
      codeForge: "github",
      owner: "acme-eng",
      name: "payments-api",
      baseBranch: "sf/egress-telemetry",
      workingBranch: "sf/egress-telemetry-tests",
    },
    workspaceSnapshotKey: "snap_01j9child_003_v1",
    gitOutcome: {
      baseSha: "f28e71a9bc10",
      headSha: "d80214be0f91",
      branchName: "sf/egress-telemetry-tests",
      filesChanged: 1,
      insertions: 0,
      deletions: 0,
      pushed: false,
    },
    status: "succeeded",
    usage: {
      inputTokens: 19400,
      outputTokens: 3280,
      cachedInputTokens: 9800,
      costUsd: 0.094,
    },
    createdAt: "2026-12-22T21:14:00.000Z",
    startedAt: "2026-12-22T21:14:04.000Z",
    finishedAt: "2026-12-22T21:18:45.000Z",
    updatedAt: "2026-12-22T21:18:45.000Z",
  },
  {
    id: "run_01j9cloud_001",
    blueprintRunId: "task_01j9done_oauth",
    scopePath: [],
    stageName: "implement",
    title: "Migrate storefront OAuth callback to PKCE with encrypted cookie state",
    triggerSource: "web",
    externalRef: "acme-eng/storefront#189",
    definitionName: "acme-engineering",
    workerName: "implementer",
    harnessType: "codex",
    harnessSessionId: "sess_cdx_5a40f2",
    model: "gpt-5-codex",
    reasoningLevel: "high",
    runnerName: "linux-standard",
    sandboxTarget: "docker://deepfactory-runner:latest",
    repoSpec: {
      codeForge: "github",
      owner: "acme-eng",
      name: "storefront",
      baseBranch: "main",
      workingBranch: "sf/oauth-pkce-cookies",
      autoCreatePr: true,
      prDraft: false,
    },
    workspaceSnapshotKey: "snap_01j9cloud_001_v3",
    gitOutcome: {
      baseSha: "71c44b29e013",
      headSha: "b509a7d31e44",
      branchName: "sf/oauth-pkce-cookies",
      filesChanged: 6,
      insertions: 17,
      deletions: 14,
      pushed: true,
      prUrl: "https://github.com/acme-eng/storefront/pull/194",
      prNumber: 194,
    },
    status: "succeeded",
    usage: {
      inputTokens: 64800,
      outputTokens: 11200,
      cachedInputTokens: 41000,
      costUsd: 0.342,
    },
    createdAt: "2026-12-22T17:20:00.000Z",
    startedAt: "2026-12-22T17:20:05.000Z",
    finishedAt: "2026-12-22T18:03:20.000Z",
    updatedAt: "2026-12-22T18:03:20.000Z",
  },
  {
    id: "run_01j9cloud_005",
    scopePath: [],
    title: "Generate OpenAPI 3.1 client types from payments-api schema",
    triggerSource: "slack",
    definitionName: "acme-engineering",
    workerName: "task-worker",
    harnessType: "gemini-cli",
    model: "gemini-2.5-pro",
    runnerName: "linux-arm64",
    repoSpec: {
      codeForge: "github",
      owner: "acme-eng",
      name: "storefront",
      baseBranch: "main",
      workingBranch: "sf/openapi-types",
      autoCreatePr: true,
      prDraft: true,
    },
    status: "queued",
    createdAt: "2026-12-22T21:52:00.000Z",
    startedAt: "2026-12-22T21:52:00.000Z",
    updatedAt: "2026-12-22T21:52:00.000Z",
  },
  {
    id: "run_01j9cloud_004",
    scopePath: [],
    title: "Harden Stripe invoice.payment_failed webhook deduplication",
    triggerSource: "cron",
    definitionName: "acme-engineering",
    workerName: "implementer",
    harnessType: "opencode",
    harnessSessionId: "sess_oc_9102d8",
    model: "claude-sonnet-4-6",
    runnerName: "linux-standard",
    sandboxTarget: "docker://deepfactory-runner:latest",
    repoSpec: {
      codeForge: "github",
      owner: "acme-eng",
      name: "payments-api",
      baseBranch: "main",
      workingBranch: "sf/stripe-dedupe-fix",
    },
    workspaceSnapshotKey: "snap_01j9cloud_004_v1",
    gitOutcome: {
      baseSha: "a4d91c08ef42",
      headSha: "e1984c52ab07",
      branchName: "sf/stripe-dedupe-fix",
      filesChanged: 2,
      insertions: 4,
      deletions: 5,
      pushed: false,
    },
    status: "failed",
    errorCode: "TEST_SUITE_FAILED",
    errorMessage:
      "Expected replay status 200 on duplicate webhook delivery ID, received 409 in tests/webhooks/stripe.test.ts:84.",
    usage: {
      inputTokens: 28900,
      outputTokens: 4310,
      cachedInputTokens: 12000,
      costUsd: 0.146,
    },
    createdAt: "2026-12-22T16:15:00.000Z",
    startedAt: "2026-12-22T16:15:09.000Z",
    finishedAt: "2026-12-22T16:38:40.000Z",
    updatedAt: "2026-12-22T16:38:40.000Z",
  },
  {
    id: "run_01j9cloud_000",
    scopePath: [],
    title: "Bump the storefront base image to Node 22",
    triggerSource: "web",
    definitionName: "acme-engineering",
    workerName: "implementer",
    harnessType: "codex",
    harnessSessionId: "sess_cdx_1c77e0",
    model: "gpt-5-codex",
    runnerName: "linux-standard",
    sandboxTarget: "docker://deepfactory-runner:latest",
    repoSpec: {
      codeForge: "github",
      owner: "acme-eng",
      name: "storefront",
      baseBranch: "main",
      workingBranch: "sf/node-22-base-image",
      autoCreatePr: true,
      prDraft: true,
    },
    workspaceSnapshotKey: "snap_01j9cloud_000_v1",
    gitOutcome: {
      baseSha: "5e0b7719ac31",
      headSha: "71c44b29e013",
      branchName: "sf/node-22-base-image",
      filesChanged: 1,
      insertions: 1,
      deletions: 1,
      pushed: true,
      prUrl: "https://github.com/acme-eng/storefront/pull/191",
      prNumber: 191,
    },
    status: "succeeded",
    usage: {
      inputTokens: 9800,
      outputTokens: 1240,
      cachedInputTokens: 5200,
      costUsd: 0.041,
    },
    createdAt: "2026-12-21T22:40:00.000Z",
    startedAt: "2026-12-21T22:40:06.000Z",
    finishedAt: "2026-12-21T22:47:30.000Z",
    updatedAt: "2026-12-21T22:47:30.000Z",
  },
  {
    id: "run_01j9wf_child_001",
    parentRunId: "run_01j9cloud_000",
    scopePath: [],
    title: "Review auth guardrails and report structured findings",
    triggerSource: "workflow:wfj_01j9wf",
    externalRef: "wfj_01j9wf:0:wfhash0",
    definitionName: "acme-engineering",
    workerName: "reviewer",
    harnessType: "pi",
    harnessSessionId: "sess_pi_wf001",
    model: "deepseek/deepseek-flash",
    reasoningLevel: "medium",
    runnerName: "linux-standard",
    repoSpec: {
      codeForge: "github",
      owner: "acme-eng",
      name: "storefront",
      baseBranch: "sf/node-22-base-image",
      autoCreatePr: false,
    },
    status: "succeeded",
    inputs: {
      prompt:
        "Review packages/core/src/auth-guardrails.ts for auth bypass or redaction gaps. Return structured findings.",
      dynamicWorker: {
        jobId: "wfj_01j9wf",
        workerName: "reviewer",
        role: "review",
        systemPrompt: "Review the diff carefully and report only concrete, reproducible findings.",
        skills: ["deepfactory-conventions"],
        applyChanges: false,
      },
      responseSchema: {
        type: "object",
        required: ["verdict", "findings"],
        properties: {
          verdict: { type: "string" },
          findings: { type: "array" },
        },
      },
    },
    outputs: {
      summary: "Reviewed auth guardrails and found one medium-severity issue in bearer token parsing.",
      structuredOutput: {
        verdict: "approve_with_findings",
        findings: [
          {
            id: "F-1",
            severity: "medium",
            summary: "Rate-limit bypass on malformed bearer token",
            file: "packages/core/src/auth-guardrails.ts",
          },
        ],
      },
    },
    usage: {
      inputTokens: 1240,
      outputTokens: 180,
      costUsd: 0.004,
    },
    createdAt: "2026-12-21T22:42:02.000Z",
    startedAt: "2026-12-21T22:42:02.000Z",
    finishedAt: "2026-12-21T22:43:40.000Z",
    updatedAt: "2026-12-21T22:43:40.000Z",
  },
  {
    id: "run_01j9wf_child_002",
    parentRunId: "run_01j9cloud_000",
    scopePath: [],
    title: "Independently verify finding F-1",
    triggerSource: "workflow:wfj_01j9wf",
    externalRef: "wfj_01j9wf:1:wfhash1",
    definitionName: "acme-engineering",
    workerName: "verifier",
    harnessType: "pi",
    harnessSessionId: "sess_pi_wf002",
    model: "deepseek/deepseek-flash",
    runnerName: "linux-standard",
    repoSpec: {
      codeForge: "github",
      owner: "acme-eng",
      name: "storefront",
      baseBranch: "sf/node-22-base-image",
      autoCreatePr: false,
    },
    status: "succeeded",
    inputs: {
      prompt:
        "Independently verify finding F-1 from the auth guardrail review. Reproduce it with a failing test if possible.",
      dynamicWorker: {
        jobId: "wfj_01j9wf",
        workerName: "verifier",
        role: "verify",
        systemPrompt: "Confirm or refute each finding with evidence from the code and tests.",
        skills: ["sandbox-tooling"],
        applyChanges: false,
      },
    },
    outputs: { summary: "Confirmed F-1: a malformed bearer token skips the rate-limit check." },
    usage: {
      inputTokens: 1560,
      outputTokens: 240,
      costUsd: 0.005,
    },
    createdAt: "2026-12-21T22:42:02.000Z",
    startedAt: "2026-12-21T22:42:02.000Z",
    finishedAt: "2026-12-21T22:44:05.000Z",
    updatedAt: "2026-12-21T22:44:05.000Z",
  },
  {
    id: "run_01j9wf_child_003",
    parentRunId: "run_01j9cloud_000",
    scopePath: [],
    title: "Apply the confirmed auth guardrail fix",
    triggerSource: "workflow:wfj_01j9wf",
    externalRef: "wfj_01j9wf:2:wfhash2",
    definitionName: "acme-engineering",
    workerName: "implementer",
    harnessType: "pi",
    harnessSessionId: "sess_pi_wf003",
    model: "deepseek/deepseek-flash",
    reasoningLevel: "high",
    runnerName: "linux-standard",
    repoSpec: {
      codeForge: "github",
      owner: "acme-eng",
      name: "storefront",
      baseBranch: "sf/node-22-base-image",
      autoCreatePr: false,
    },
    status: "succeeded",
    inputs: {
      prompt: "Apply the minimal fix for confirmed finding F-1 in packages/core/src/auth-guardrails.ts and add a regression test.",
      dynamicWorker: {
        jobId: "wfj_01j9wf",
        workerName: "implementer",
        role: "implement",
        systemPrompt: "Apply only the scoped fix and tests to the root workspace.",
        skills: ["deepfactory-conventions"],
        applyChanges: true,
      },
    },
    outputs: {
      summary: "Updated bearer-token parsing and added a regression test for F-1.",
    },
    usage: {
      inputTokens: 1800,
      outputTokens: 300,
      costUsd: 0.003,
    },
    createdAt: "2026-12-21T22:44:12.000Z",
    startedAt: "2026-12-21T22:44:12.000Z",
    finishedAt: "2026-12-21T22:45:02.000Z",
    updatedAt: "2026-12-21T22:45:02.000Z",
  },
];

const RUN_MESSAGES_BY_ID: Record<string, RunMessageRecord[]> = {
  run_01j9cloud_000: [
    {
      id: "msg_01j9c0_1",
      runId: "run_01j9cloud_000",
      seq: 1,
      role: "user",
      author: "maya.chen",
      content: "Bump the storefront base image to Node 22 and check the build still passes.",
      status: "completed",
      snapshotKey: "snap_01j9cloud_000_v1",
      createdAt: "2026-12-21T22:40:06.000Z",
      startedAt: "2026-12-21T22:40:07.000Z",
      finishedAt: "2026-12-21T22:47:30.000Z",
    },
  ],
  run_01j9cloud_002: [
    {
      id: "msg_01j9c2_1",
      runId: "run_01j9cloud_002",
      seq: 1,
      role: "user",
      author: "blueprint:implement",
      content:
        "Implement structured `egress_blocked` audit telemetry in `EgressProxy` for Docker sandboxes and add regression tests covering IPv6 loopback and CONNECT tunnels.",
      status: "running",
      snapshotKey: "snap_01j9cloud_002_v2",
      createdAt: "2026-12-22T21:12:08.000Z",
      startedAt: "2026-12-22T21:12:09.000Z",
    },
    {
      id: "msg_01j9c2_2",
      runId: "run_01j9cloud_002",
      seq: 2,
      role: "user",
      author: "maya.chen",
      content: "Record the port too, not only the host.",
      status: "queued",
      createdAt: "2026-12-22T21:20:00.000Z",
    },
  ],
  run_01j9spec_002: [
    {
      id: "msg_01j9s2_1",
      runId: "run_01j9spec_002",
      seq: 1,
      role: "user",
      author: "github-webhook",
      content:
        "Draft the technical specification and PostgreSQL migration plan for `idempotency_keys` and `webhook_retry_ledger` in `acme-eng/payments-api`.",
      status: "completed",
      snapshotKey: "snap_01j9spec_002_v1",
      createdAt: "2026-12-22T21:35:05.000Z",
      startedAt: "2026-12-22T21:35:06.000Z",
      finishedAt: "2026-12-22T21:41:55.000Z",
    },
  ],
  run_01j9child_003: [
    {
      id: "msg_01j9ch3_1",
      runId: "run_01j9child_003",
      seq: 1,
      role: "user",
      author: "run_01j9cloud_002",
      content:
        "Write focused unit tests for EgressProxy CONNECT tunnel denials, IPv6 loopback blocks, and redacted telemetry payloads.",
      status: "completed",
      snapshotKey: "snap_01j9child_003_v1",
      createdAt: "2026-12-22T21:14:04.000Z",
      startedAt: "2026-12-22T21:14:05.000Z",
      finishedAt: "2026-12-22T21:18:45.000Z",
    },
  ],
  run_01j9cloud_001: [
    {
      id: "msg_01j9c1_1",
      runId: "run_01j9cloud_001",
      seq: 1,
      role: "user",
      author: "maya.chen",
      content:
        "Migrate the storefront OAuth callback from unsigned session storage to PKCE with AES-256-GCM encrypted HttpOnly cookie state and open a PR.",
      status: "completed",
      snapshotKey: "snap_01j9cloud_001_v3",
      createdAt: "2026-12-22T17:20:05.000Z",
      startedAt: "2026-12-22T17:20:06.000Z",
      finishedAt: "2026-12-22T18:03:20.000Z",
    },
  ],
  run_01j9cloud_005: [
    {
      id: "msg_01j9c5_1",
      runId: "run_01j9cloud_005",
      seq: 1,
      role: "user",
      author: "slack:/deepfactory",
      content:
        "Regenerate TypeScript client types from `payments-api/openapi.yaml` and verify storefront typecheck passes.",
      status: "queued",
      createdAt: "2026-12-22T21:52:00.000Z",
    },
  ],
  run_01j9cloud_004: [
    {
      id: "msg_01j9c4_1",
      runId: "run_01j9cloud_004",
      seq: 1,
      role: "user",
      author: "cron:nightly-hardening",
      content:
        "Ensure duplicate Stripe `invoice.payment_failed` webhook deliveries return idempotent 200 OK instead of 409 conflict.",
      status: "failed",
      snapshotKey: "snap_01j9cloud_004_v1",
      createdAt: "2026-12-22T16:15:09.000Z",
      startedAt: "2026-12-22T16:15:10.000Z",
      finishedAt: "2026-12-22T16:38:40.000Z",
    },
  ],
  run_01j9wf_child_001: [
    {
      id: "msg_01j9wf1_1",
      runId: "run_01j9wf_child_001",
      seq: 1,
      role: "user",
      author: "run_01j9cloud_000",
      content:
        "Review packages/core/src/auth-guardrails.ts for auth bypass or redaction gaps. Return structured findings.",
      status: "completed",
      createdAt: "2026-12-21T22:42:02.000Z",
      startedAt: "2026-12-21T22:42:02.000Z",
      finishedAt: "2026-12-21T22:43:40.000Z",
    },
  ],
  run_01j9wf_child_002: [
    {
      id: "msg_01j9wf2_1",
      runId: "run_01j9wf_child_002",
      seq: 1,
      role: "user",
      author: "run_01j9cloud_000",
      content:
        "Independently verify finding F-1 from the auth guardrail review. Reproduce it with a failing test if possible.",
      status: "completed",
      createdAt: "2026-12-21T22:42:02.000Z",
      startedAt: "2026-12-21T22:42:02.000Z",
      finishedAt: "2026-12-21T22:44:05.000Z",
    },
  ],
  run_01j9wf_child_003: [
    {
      id: "msg_01j9wf3_1",
      runId: "run_01j9wf_child_003",
      seq: 1,
      role: "user",
      author: "run_01j9cloud_000",
      content:
        "Apply the minimal fix for confirmed finding F-1 in packages/core/src/auth-guardrails.ts and add a regression test.",
      status: "completed",
      createdAt: "2026-12-21T22:44:12.000Z",
      startedAt: "2026-12-21T22:44:12.000Z",
      finishedAt: "2026-12-21T22:45:02.000Z",
    },
  ],
};

const MAILBOX_BY_RUN_ID: Record<string, RunMailboxMessage[]> = {
  run_01j9cloud_002: [
    {
      id: "mbx_01",
      fromRunId: "run_01j9cloud_002",
      toRunId: "run_01j9child_003",
      kind: "message",
      body: "Telemetry emitter is wired in `src/egress-proxy.ts`. Please cover IPv6 `[::1]` and CONNECT denials in `test/egress-telemetry.test.ts`.",
      readAt: "2026-12-22T21:14:20.000Z",
      createdAt: "2026-12-22T21:14:06.000Z",
    },
    {
      id: "mbx_02",
      fromRunId: "run_01j9child_003",
      toRunId: "run_01j9cloud_002",
      kind: "result",
      body: "Added 9 regression cases in `test/egress-telemetry.test.ts` (all passing in 142ms). Ready to merge into `sf/egress-telemetry`.",
      readAt: "2026-12-22T21:19:02.000Z",
      createdAt: "2026-12-22T21:18:40.000Z",
    },
  ],
  run_01j9child_003: [
    {
      id: "mbx_01",
      fromRunId: "run_01j9cloud_002",
      toRunId: "run_01j9child_003",
      kind: "message",
      body: "Telemetry emitter is wired in `src/egress-proxy.ts`. Please cover IPv6 `[::1]` and CONNECT denials in `test/egress-telemetry.test.ts`.",
      readAt: "2026-12-22T21:14:20.000Z",
      createdAt: "2026-12-22T21:14:06.000Z",
    },
    {
      id: "mbx_02",
      fromRunId: "run_01j9child_003",
      toRunId: "run_01j9cloud_002",
      kind: "result",
      body: "Added 9 regression cases in `test/egress-telemetry.test.ts` (all passing in 142ms). Ready to merge into `sf/egress-telemetry`.",
      readAt: "2026-12-22T21:19:02.000Z",
      createdAt: "2026-12-22T21:18:40.000Z",
    },
  ],
};

type SampleEvent = EventRecord["event"];

/** Numbers a run's events, given as [time, event] pairs. */
function sampleEvents(
  run: Pick<EventRecord, "runId" | "blueprintRunId" | "stageName">,
  entries: Array<[ts: string, ...events: SampleEvent[]]>,
): EventRecord[] {
  return entries
    .flatMap(([ts, ...events]) => events.map((event) => ({ ts, event })))
    .map(({ ts, event }, i) => ({ seq: i + 1, ...run, event, ts }));
}

/** A tool call and its result. */
function sampleTool(
  callId: string,
  name: string,
  input: Record<string, unknown>,
  output: string,
): SampleEvent[] {
  return [
    { kind: "tool_use", callId, name, input },
    { kind: "tool_result", callId, output },
  ];
}

const say = (text: string): SampleEvent => ({ kind: "assistant_text", text });

const RUN_EVENTS_BY_ID: Record<string, EventRecord[]> = {
  run_01j9cloud_000: sampleEvents({ runId: "run_01j9cloud_000" }, [
    [
      "2026-12-21T22:40:07.000Z",
      {
        kind: "user_message",
        author: "maya.chen",
        content: "Bump the storefront base image to Node 22 and check the build still passes.",
      },
    ],
    [
      "2026-12-21T22:40:20.000Z",
      ...sampleTool("c0_1", "Read", { path: "Dockerfile" }, "FROM node:20-bookworm-slim AS base"),
      ...sampleTool("c0_2", "Edit", { path: "Dockerfile" }, "Changed 1 line."),
    ],
    [
      "2026-12-21T22:41:05.000Z",
      ...sampleTool("c0_3", "Bash", { command: "docker build ." }, "Built in 5m 48s."),
    ],
    [
      "2026-12-21T22:42:00.000Z",
      {
        kind: "workflow_job_started",
        jobId: "wfj_01j9wf",
        planRevision: 1,
        workers: ["reviewer", "verifier", "implementer"],
      },
      { kind: "workflow_phase", jobId: "wfj_01j9wf", title: "Fan-out review", atOrdinal: 0 },
      {
        kind: "workflow_log",
        jobId: "wfj_01j9wf",
        message: "Dispatching 2 read-only reviewers in parallel.",
      },
      {
        kind: "workflow_step_started",
        jobId: "wfj_01j9wf",
        stepId: "wfs_01j9wf_0",
        ordinal: 0,
        worker: "reviewer",
        title: "Review auth guardrails",
        childRunId: "run_01j9wf_child_001",
      },
      {
        kind: "workflow_step_started",
        jobId: "wfj_01j9wf",
        stepId: "wfs_01j9wf_1",
        ordinal: 1,
        worker: "verifier",
        title: "Verify finding F-1",
        childRunId: "run_01j9wf_child_002",
      },
    ],
    [
      "2026-12-21T22:43:40.000Z",
      {
        kind: "workflow_step_completed",
        jobId: "wfj_01j9wf",
        stepId: "wfs_01j9wf_0",
        ordinal: 0,
        worker: "reviewer",
        status: "succeeded",
        childRunId: "run_01j9wf_child_001",
        usage: { inputTokens: 1240, outputTokens: 180, costUsd: 0.004 },
      },
    ],
    [
      "2026-12-21T22:44:05.000Z",
      {
        kind: "workflow_step_completed",
        jobId: "wfj_01j9wf",
        stepId: "wfs_01j9wf_1",
        ordinal: 1,
        worker: "verifier",
        status: "succeeded",
        childRunId: "run_01j9wf_child_002",
        usage: { inputTokens: 1560, outputTokens: 240, costUsd: 0.005 },
      },
    ],
    [
      "2026-12-21T22:44:10.000Z",
      { kind: "workflow_phase", jobId: "wfj_01j9wf", title: "Apply confirmed fix", atOrdinal: 2 },
      {
        kind: "workflow_log",
        jobId: "wfj_01j9wf",
        message: "Applying the confirmed guardrail fix to the root workspace.",
      },
      {
        kind: "workflow_step_started",
        jobId: "wfj_01j9wf",
        stepId: "wfs_01j9wf_2",
        ordinal: 2,
        worker: "implementer",
        title: "Apply guardrail fix",
        childRunId: "run_01j9wf_child_003",
      },
    ],
    [
      "2026-12-21T22:45:02.000Z",
      {
        kind: "workflow_step_completed",
        jobId: "wfj_01j9wf",
        stepId: "wfs_01j9wf_2",
        ordinal: 2,
        worker: "implementer",
        status: "failed",
        childRunId: "run_01j9wf_child_003",
        error: "Apply conflict: packages/core/src/auth-guardrails.ts (1 conflict).",
        usage: { inputTokens: 1800, outputTokens: 300, costUsd: 0.003 },
      },
    ],
    [
      "2026-12-21T22:45:04.000Z",
      {
        kind: "workflow_log",
        jobId: "wfj_01j9wf",
        message: "Caught apply conflict; reporting it in the job result.",
      },
      { kind: "workflow_job_completed", jobId: "wfj_01j9wf", status: "completed" },
    ],
    [
      "2026-12-21T22:47:25.000Z",
      say("The base image is now `node:22-bookworm-slim`. The build passes, and I opened PR #191."),
    ],
  ]),
  run_01j9egress_triage: sampleEvents(
    { runId: "run_01j9egress_triage", blueprintRunId: "task_01j9run_egress", stageName: "triage" },
    [
      [
        "2026-12-22T20:01:10.000Z",
        ...sampleTool(
          "et_1",
          "Grep",
          { pattern: "EgressProxy" },
          "src/sandbox/egress-proxy.ts\nsrc/sandbox/docker-provider.ts\nsrc/telemetry/audit-events.ts",
        ),
        ...sampleTool("et_2", "Read", { path: "src/telemetry/audit-events.ts" }, "88 lines"),
      ],
      [
        "2026-12-22T20:03:50.000Z",
        say(
          "Blocked requests are dropped without a record today. This adds a new audit event, so I'm writing a short spec first.",
        ),
      ],
    ],
  ),
  run_01j9egress_spec: sampleEvents(
    { runId: "run_01j9egress_spec", blueprintRunId: "task_01j9run_egress", stageName: "spec" },
    [
      [
        "2026-12-22T20:04:40.000Z",
        ...sampleTool("es_1", "Read", { path: "src/sandbox/egress-proxy.ts" }, "246 lines"),
        ...sampleTool("es_2", "Read", { path: "docs/telemetry.md" }, "61 lines"),
        ...sampleTool("es_3", "Write", { path: "docs/specs/egress-audit.md" }, "Wrote 74 lines."),
      ],
      [
        "2026-12-22T20:04:58.000Z",
        say(
          "Each blocked request would add an `egress_blocked` event with the host, port and matching rule. Query strings and auth headers are never stored.",
        ),
      ],
      [
        "2026-12-22T20:05:00.000Z",
        {
          kind: "gate_opened",
          gateName: "schema_signoff",
          prompt: GATE_ANSWERED_EGRESS.prompt,
        },
      ],
      [
        "2026-12-22T20:11:00.000Z",
        {
          kind: "gate_answered",
          gateId: GATE_ANSWERED_EGRESS.id,
          gateName: "schema_signoff",
          answer: "approved",
          note: GATE_ANSWERED_EGRESS.responseNote,
          answeredBy: GATE_ANSWERED_EGRESS.answeredBy,
        },
      ],
    ],
  ),
  run_01j9cloud_002: sampleEvents(
    { runId: "run_01j9cloud_002", blueprintRunId: "task_01j9run_egress", stageName: "implement" },
    [
      [
        "2026-12-22T21:12:09.000Z",
        {
          kind: "session_init",
          harnessType: "claude-code",
          sessionId: "sess_cc_8f21a9",
          model: "claude-sonnet-4-6",
        },
      ],
      [
        "2026-12-22T21:12:14.000Z",
        ...sampleTool(
          "call_01",
          "Read",
          { path: "src/sandbox/egress-proxy.ts" },
          "Read 246 lines from src/sandbox/egress-proxy.ts (allowlist matcher at line 94).",
        ),
        ...sampleTool("call_02", "Read", { path: "src/telemetry/audit-events.ts" }, "88 lines"),
        ...sampleTool("call_03", "Grep", { pattern: "isAllowed\\(" }, "3 matches in 2 files"),
      ],
      [
        "2026-12-22T21:12:50.000Z",
        say(
          "The proxy rejects a request in two places: plain HTTP and `CONNECT` tunnels. I'll record both from one helper so they can't drift apart.",
        ),
      ],
      [
        "2026-12-22T21:13:30.000Z",
        ...sampleTool("call_04", "Edit", { path: "src/sandbox/egress-proxy.ts" }, "Edited 2 places."),
        ...sampleTool("call_05", "Edit", { path: "src/telemetry/audit-events.ts" }, "Edited 1 place."),
        ...sampleTool("call_06", "Edit", { path: "docs/telemetry.md" }, "Edited 1 place."),
      ],
      [
        "2026-12-22T21:13:58.000Z",
        say(
          "Blocked requests now add an `egress_blocked` event, with query strings and auth headers removed. A sub-agent is writing the IPv6 and `CONNECT` tests.",
        ),
      ],
      [
        "2026-12-22T21:20:00.000Z",
        {
          kind: "subagent_started",
          subagentId: "sub_01j9a7c3",
          parentRunId: "run_01j9cloud_002",
          mode: "inline",
          title: "Add IPv6/CONNECT cases to egress audit tests",
          prompt:
            "Add IPv6 and CONNECT denial cases to the egress audit test helper, run the tests, and summarize the new coverage.",
          workerName: "implementer",
          harnessType: "claude-code",
          model: "claude-sonnet-4-6",
          reasoningLevel: "medium",
        },
      ],
      [
        "2026-12-22T21:20:40.000Z",
        {
          kind: "subagent_event",
          subagentId: "sub_01j9a7c3",
          parentRunId: "run_01j9cloud_002",
          event: {
            kind: "tool_use",
            callId: "subtool_1",
            name: "Edit",
            input: { path: "test/egress-audit.test.ts" },
          },
        },
        {
          kind: "subagent_event",
          subagentId: "sub_01j9a7c3",
          parentRunId: "run_01j9cloud_002",
          event: {
            kind: "tool_result",
            callId: "subtool_1",
            output: "Added IPv6 [::1], blocked CONNECT and query-redaction cases.",
            isError: false,
          },
        },
      ],
      [
        "2026-12-22T21:23:10.000Z",
        {
          kind: "subagent_event",
          subagentId: "sub_01j9a7c3",
          parentRunId: "run_01j9cloud_002",
          event: {
            kind: "assistant_text",
            text: "Added 3 cases for IPv6, CONNECT denial and query-string redaction; all pass.",
          },
        },
        {
          kind: "subagent_completed",
          subagentId: "sub_01j9a7c3",
          parentRunId: "run_01j9cloud_002",
          mode: "inline",
          status: "succeeded",
          summary:
            "Added 3 cases for IPv6, CONNECT denial and query-string redaction; all pass.",
          usage: { inputTokens: 14200, outputTokens: 2100, cachedInputTokens: 6000, costUsd: 0.071 },
          durationMs: 190000,
          harnessSessionId: "sess_sub_7a31",
        },
      ],
      [
        "2026-12-22T21:14:03.000Z",
        ...sampleTool(
          "call_07",
          "spawn_child_run",
          {
            worker: "implementer",
            harness: "codex",
            title: "Write EgressProxy CONNECT denial & IPv6 regression tests",
          },
          "Spawned child run run_01j9child_003 (codex / linux-arm64). Mailbox active.",
        ),
      ],
      [
        "2026-12-22T21:19:15.000Z",
        { kind: "usage", usage: { inputTokens: 48200, outputTokens: 6940, costUsd: 0.248 } },
        {
          kind: "tool_use",
          callId: "call_08",
          name: "Bash",
          input: { command: "bun test packages/adapter-sandbox-docker" },
        },
      ],
    ],
  ),
  run_01j9spec_001: sampleEvents(
    { runId: "run_01j9spec_001", blueprintRunId: "task_01j9spec_checkout", stageName: "triage" },
    [
      [
        "2026-12-22T21:31:00.000Z",
        ...sampleTool("st_1", "Read", { path: "src/checkout/payments.ts" }, "312 lines"),
        ...sampleTool("st_2", "Read", { path: "src/webhooks/stripe.ts" }, "190 lines"),
        ...sampleTool("st_3", "Grep", { pattern: "deliveryId" }, "7 matches in 4 files"),
      ],
      [
        "2026-12-22T21:34:35.000Z",
        say(
          "Retried checkouts can charge twice today. The fix needs two new tables, so I'm planning the migration first.",
        ),
      ],
      [
        "2026-12-22T21:34:45.000Z",
        {
          kind: "stage_transition",
          fromStage: "triage",
          toStage: "spec",
          reason: "Requires PostgreSQL schema migration for idempotency ledger.",
        },
      ],
    ],
  ),
  run_01j9spec_002: sampleEvents(
    { runId: "run_01j9spec_002", blueprintRunId: "task_01j9spec_checkout", stageName: "spec" },
    [
      [
        "2026-12-22T21:35:06.000Z",
        {
          kind: "session_init",
          harnessType: "claude-code",
          sessionId: "sess_cc_3c90e1",
          model: "claude-sonnet-4-6",
        },
      ],
      [
        "2026-12-22T21:36:10.000Z",
        ...sampleTool("sp_1", "Read", { path: "migrations/0013_refunds.sql" }, "42 lines"),
        ...sampleTool("sp_2", "Read", { path: "src/db/schema.ts" }, "504 lines"),
        ...sampleTool(
          "sp_3",
          "Write",
          { path: "migrations/0014_idempotency_ledger.sql" },
          "Wrote 31 lines.",
        ),
        ...sampleTool(
          "sp_4",
          "Write",
          { path: "docs/specs/0014-idempotency-ledger.md" },
          "Wrote 58 lines.",
        ),
      ],
      [
        "2026-12-22T21:41:50.000Z",
        say(
          [
            "The migration and spec are ready to review. It adds two tables:",
            "",
            "- `idempotency_keys` returns the first result when a checkout is retried",
            "- `webhook_retry_ledger` records each delivery once, by provider and delivery ID",
            "",
            "Indexes build without locking writes, and there's a rollback script.",
          ].join("\n"),
        ),
      ],
      [
        "2026-12-22T21:42:00.000Z",
        { kind: "gate_opened", gateName: "schema_signoff", prompt: GATE_OPEN_SCHEMA.prompt },
      ],
    ],
  ),
  run_01j9child_003: sampleEvents({ runId: "run_01j9child_003" }, [
    [
      "2026-12-22T21:14:05.000Z",
      {
        kind: "session_init",
        harnessType: "codex",
        sessionId: "sess_cdx_7b119d",
        model: "gpt-5-codex",
      },
    ],
    [
      "2026-12-22T21:15:00.000Z",
      ...sampleTool(
        "ch_1",
        "Write",
        { path: "test/egress-telemetry.test.ts" },
        "Wrote 9 test cases.",
      ),
      ...sampleTool("ch_2", "Bash", { command: "bun test egress-telemetry" }, "9 pass, 0 fail"),
    ],
    [
      "2026-12-22T21:18:35.000Z",
      say(
        "Added 9 tests for IPv6 `[::1]`, blocked `CONNECT` tunnels and query strings being removed from `egress_blocked` events.",
      ),
    ],
    [
      "2026-12-22T21:18:45.000Z",
      {
        kind: "run_completed",
        status: "succeeded",
        summary: "9/9 EgressProxy regression tests passed in 142ms.",
      },
    ],
  ]),
  run_01j9oauth_spec: sampleEvents(
    { runId: "run_01j9oauth_spec", blueprintRunId: "task_01j9done_oauth", stageName: "spec" },
    [
      [
        "2026-12-22T17:02:00.000Z",
        ...sampleTool("os_1", "Read", { path: "src/auth/callback.ts" }, "164 lines"),
        ...sampleTool("os_2", "Read", { path: "src/auth/session.ts" }, "97 lines"),
        ...sampleTool("os_3", "Write", { path: "docs/specs/oauth-pkce.md" }, "Wrote 49 lines."),
      ],
      [
        "2026-12-22T17:09:50.000Z",
        say(
          "The callback trusts an unsigned `state` value today. I'd move it to an encrypted cookie that expires after 10 minutes. People who are already signed in stay signed in.",
        ),
      ],
      [
        "2026-12-22T17:10:00.000Z",
        { kind: "gate_opened", gateName: "schema_signoff", prompt: GATE_ANSWERED_OAUTH.prompt },
      ],
      [
        "2026-12-22T17:18:00.000Z",
        {
          kind: "gate_answered",
          gateId: GATE_ANSWERED_OAUTH.id,
          gateName: "schema_signoff",
          answer: "approved",
          note: GATE_ANSWERED_OAUTH.responseNote,
          answeredBy: GATE_ANSWERED_OAUTH.answeredBy,
        },
      ],
    ],
  ),
  run_01j9cloud_001: sampleEvents(
    { runId: "run_01j9cloud_001", blueprintRunId: "task_01j9done_oauth", stageName: "implement" },
    [
      [
        "2026-12-22T17:20:06.000Z",
        {
          kind: "session_init",
          harnessType: "codex",
          sessionId: "sess_cdx_5a40f2",
          model: "gpt-5-codex",
        },
      ],
      [
        "2026-12-22T17:24:00.000Z",
        ...sampleTool("call_pkce_1", "Edit", { path: "src/auth/callback.ts" }, "Edited 4 places."),
        ...sampleTool("call_pkce_2", "Edit", { path: "src/auth/session.ts" }, "Edited 2 places."),
        ...sampleTool("call_pkce_3", "Write", { path: "src/auth/pkce.ts" }, "Wrote 63 lines."),
      ],
      [
        "2026-12-22T18:01:40.000Z",
        ...sampleTool(
          "call_pkce_4",
          "Bash",
          { command: "bun test tests/auth/oauth-pkce.test.ts" },
          "48 pass, 0 fail [612ms]",
        ),
      ],
      [
        "2026-12-22T18:03:20.000Z",
        {
          kind: "run_completed",
          status: "succeeded",
          summary: "Moved the OAuth state into an encrypted cookie and opened PR #194.",
        },
      ],
    ],
  ),
  run_01j9oauth_handoff: sampleEvents(
    { runId: "run_01j9oauth_handoff", blueprintRunId: "task_01j9done_oauth", stageName: "handoff" },
    [
      [
        "2026-12-22T18:05:45.000Z",
        say(
          [
            "Sign-in now uses PKCE, and the callback state lives in an encrypted cookie instead of the session.",
            "",
            "- A tampered or expired cookie sends people back to sign in",
            "- Existing sessions keep working",
            "- All 48 auth tests pass",
          ].join("\n"),
        ),
      ],
    ],
  ),
  run_01j9cloud_005: sampleEvents({ runId: "run_01j9cloud_005" }, [
    [
      "2026-12-22T21:52:00.000Z",
      { kind: "run_status", status: "queued", reason: "Waiting for linux-arm64 runner slot" },
    ],
  ]),
  run_01j9wf_child_001: sampleEvents({ runId: "run_01j9wf_child_001" }, [
    ["2026-12-21T22:42:03.000Z", say("Reviewed auth guardrails and found one medium-severity issue.")],
    [
      "2026-12-21T22:43:40.000Z",
      { kind: "run_completed", status: "succeeded", summary: "Reviewed auth guardrails and found one medium-severity issue." },
    ],
  ]),
  run_01j9wf_child_002: sampleEvents({ runId: "run_01j9wf_child_002" }, [
    ["2026-12-21T22:42:30.000Z", say("Confirmed F-1 with a failing test.")],
    [
      "2026-12-21T22:44:05.000Z",
      { kind: "run_completed", status: "succeeded", summary: "Confirmed F-1 with a failing test." },
    ],
  ]),
  run_01j9wf_child_003: sampleEvents({ runId: "run_01j9wf_child_003" }, [
    ["2026-12-21T22:44:40.000Z", say("Updated bearer-token parsing and added a regression test for F-1.")],
    [
      "2026-12-21T22:45:02.000Z",
      { kind: "run_completed", status: "succeeded", summary: "Updated bearer-token parsing and added a regression test for F-1." },
    ],
  ]),
  run_01j9cloud_004: sampleEvents({ runId: "run_01j9cloud_004" }, [
    [
      "2026-12-22T16:15:10.000Z",
      {
        kind: "session_init",
        harnessType: "opencode",
        sessionId: "sess_oc_9102d8",
        model: "claude-sonnet-4-6",
      },
    ],
    [
      "2026-12-22T16:16:30.000Z",
      ...sampleTool("c4_1", "Read", { path: "src/webhooks/stripe.ts" }, "190 lines"),
      ...sampleTool("c4_2", "Edit", { path: "src/webhooks/stripe.ts" }, "Edited 1 place."),
      ...sampleTool("c4_3", "Edit", { path: "tests/webhooks/stripe.test.ts" }, "Edited 1 place."),
      ...sampleTool("c4_4", "Bash", { command: "bun test tests/webhooks" }, "11 pass, 1 fail"),
    ],
    [
      "2026-12-22T16:38:30.000Z",
      say(
        "Duplicate deliveries still get a 409. The unique index rejects the second insert before my new check runs.",
      ),
    ],
    [
      "2026-12-22T16:38:38.000Z",
      {
        kind: "error",
        code: "TEST_SUITE_FAILED",
        message:
          "Expected replay status 200 on duplicate webhook delivery ID, received 409 in tests/webhooks/stripe.test.ts:84.",
      },
    ],
    [
      "2026-12-22T16:38:40.000Z",
      {
        kind: "run_completed",
        status: "failed",
        summary: "1 failing integration assertion in stripe.test.ts.",
      },
    ],
  ]),
};

const RUN_DIFFS_BY_ID: Record<string, RunDiffResponse> = {
  run_01j9cloud_000: {
    runId: "run_01j9cloud_000",
    snapshotKey: "snap_01j9cloud_000_v1",
    capturedAt: "2026-12-21T22:47:20.000Z",
    branchName: "sf/node-22-base-image",
    baseSha: "5e0b7719ac31",
    headSha: "71c44b29e013",
    stats: { filesChanged: 1, insertions: 1, deletions: 1 },
    untrackedFiles: [],
    unifiedDiff: `diff --git a/Dockerfile b/Dockerfile
index 0f3c1d2..b81e6aa 100644
--- a/Dockerfile
+++ b/Dockerfile
@@ -1,3 +1,3 @@
-FROM node:20-bookworm-slim AS base
+FROM node:22-bookworm-slim AS base
 WORKDIR /app
 COPY package.json ./
`,
  },
  run_01j9cloud_002: {
    runId: "run_01j9cloud_002",
    snapshotKey: "snap_01j9cloud_002_v2",
    capturedAt: "2026-12-22T21:19:20.000Z",
    branchName: "sf/egress-telemetry",
    baseSha: "a4d91c08ef42",
    headSha: "f28e71a9bc10",
    stats: { filesChanged: 6, insertions: 23, deletions: 11 },
    untrackedFiles: [
      "docs/egress-flow.png",
      "test/egress-telemetry.test.ts",
      "test/fixtures/blocked-requests.ndjson",
    ],
    unifiedDiff: `diff --git a/src/sandbox/blocked-hosts-log.ts b/src/sandbox/blocked-hosts-log.ts
deleted file mode 100644
index da46b4f..0000000
--- a/src/sandbox/blocked-hosts-log.ts
+++ /dev/null
@@ -1,6 +0,0 @@
-import { appendFile } from "node:fs/promises";
-
-/** Appends blocked hosts to a local text file. */
-export async function logBlockedHost(host: string): Promise<void> {
-  await appendFile("/tmp/blocked-hosts.log", \`\${host}\\n\`);
-}
diff --git a/src/sandbox/egress-proxy.ts b/src/sandbox/egress-proxy.ts
index e7e7210..fbc168b 100644
--- a/src/sandbox/egress-proxy.ts
+++ b/src/sandbox/egress-proxy.ts
@@ -1,22 +1,38 @@
 import { matchesAllowlist } from "./allowlist";
+import type { AuditSink } from "../telemetry/audit-event";
 import type { Logger } from "../logger";
 
 export interface EgressProxyOptions {
   allowedHosts: string[];
   logger: Logger;
+  onAuditEvent?: AuditSink;
+}
+
+export function toHostname(target: string): string {
+  const withoutScheme = target.replace(/^https?:\\/\\//i, "");
+  const authority = withoutScheme.split(/[/?#]/)[0] ?? "";
+  return authority.startsWith("[")
+    ? authority.slice(0, authority.indexOf("]") + 1)
+    : (authority.split(":")[0] ?? "");
 }
 
 export class EgressProxy {
   constructor(private readonly options: EgressProxyOptions) {}
 
   async evaluate(method: string, target: string): Promise<Response | null> {
-    const host = target.split(":")[0] ?? target;
+    const host = toHostname(target);
     if (matchesAllowlist(host, this.options.allowedHosts)) return null;
-    return this.handleBlockedHost(host);
+    return this.handleBlockedHost(method, host);
   }
 
-  private handleBlockedHost(host: string): Response {
-    this.options.logger.warn(\`Blocked egress to \${host}\`);
+  private handleBlockedHost(method: string, host: string): Response {
+    this.options.onAuditEvent?.({
+      kind: "egress_blocked",
+      method,
+      host,
+      ts: new Date().toISOString(),
+    });
+    this.options.logger.warn(\`Blocked egress (\${method}) to \${host}\`);
     return new Response("Forbidden by DeepFactory EgressProxy", { status: 403 });
   }
 }
diff --git a/src/sandbox/audit-event.ts b/src/telemetry/audit-event.ts
similarity index 79%
rename from src/sandbox/audit-event.ts
rename to src/telemetry/audit-event.ts
index df81106..56f90d0 100644
--- a/src/sandbox/audit-event.ts
+++ b/src/telemetry/audit-event.ts
@@ -1,5 +1,7 @@
 export interface AuditEvent {
-  kind: string;
+  kind: "egress_blocked";
+  method: string;
+  host: string;
   ts: string;
 }
 `,
  },
  run_01j9cloud_001: {
    runId: "run_01j9cloud_001",
    snapshotKey: "snap_01j9cloud_001_v3",
    capturedAt: "2026-12-22T18:03:18.000Z",
    branchName: "sf/oauth-pkce-cookies",
    baseSha: "71c44b29e013",
    headSha: "71c44b29e013",
    stats: { filesChanged: 6, insertions: 17, deletions: 14 },
    untrackedFiles: [
      "src/auth/pkce-cookie.ts",
      "tests/auth/oauth-pkce.test.ts",
    ],
    unifiedDiff: `diff --git a/src/auth/oauth-callback.ts b/src/auth/oauth-callback.ts
index 07ff8ac..821297e 100644
--- a/src/auth/oauth-callback.ts
+++ b/src/auth/oauth-callback.ts
@@ -1,13 +1,16 @@
+import { timingSafeEqual } from "../crypto";
 import { exchangeCode } from "./token";
 import { badRequest, parseCallback, redirectWithSession } from "./http";
-import { session } from "./session";
+import { readPkceCookie } from "./pkce-cookie";
+import { toRelativePath } from "./redirects";
 
 export async function handleOAuthCallback(req: Request) {
   const { code, state } = parseCallback(req);
-  const verifier = session.get("oauth_verifier");
-  if (!verifier) return badRequest("Missing state");
-  if (session.get("oauth_state") !== state) return badRequest("Invalid state");
-  const returnTo = session.get("return_to") ?? "/";
-  const token = await exchangeCode(code, verifier);
+  const saved = await readPkceCookie(req);
+  if (!saved || !timingSafeEqual(saved.state, state)) {
+    return badRequest("Sign-in link expired. Try again.");
+  }
+  const returnTo = toRelativePath(saved.returnTo);
+  const token = await exchangeCode(code, saved.verifier);
   return redirectWithSession(token, returnTo);
 }
diff --git a/src/auth/redirects.ts b/src/auth/redirects.ts
index 682697a..96d6b21 100644
--- a/src/auth/redirects.ts
+++ b/src/auth/redirects.ts
@@ -1,3 +1,8 @@
 export function loginUrl(returnTo: string) {
-  return \`/login?return_to=\${encodeURIComponent(returnTo)}\`;
+  return \`/login?return_to=\${encodeURIComponent(toRelativePath(returnTo))}\`;
+}
+
+/** Keeps redirects on this site. */
+export function toRelativePath(target: string) {
+  return /^\\/(?![/\\\\])/.test(target) ? target : "/";
 }
diff --git a/src/auth/session.ts b/src/auth/session.ts
index 28ac49e..aea0fe9 100644
--- a/src/auth/session.ts
+++ b/src/auth/session.ts
@@ -5,9 +5,3 @@ export const session = {
   set: (key: string, value: string) => store.set(key, value),
   delete: (key: string) => store.delete(key),
 };
-
-export function rememberOAuthState(state: string, verifier: string, returnTo: string) {
-  session.set("oauth_state", state);
-  session.set("oauth_verifier", verifier);
-  session.set("return_to", returnTo);
-}
diff --git a/src/config/cookies.ts b/src/config/cookies.ts
index bb11acb..418edf1 100644
--- a/src/config/cookies.ts
+++ b/src/config/cookies.ts
@@ -1,5 +1,6 @@
 export const cookieDefaults = {
   path: "/",
   secure: true,
-  sameSite: "none",
+  httpOnly: true,
+  sameSite: "lax",
 } as const;`,
  },
  run_01j9spec_002: {
    runId: "run_01j9spec_002",
    snapshotKey: "snap_01j9spec_002_v1",
    capturedAt: "2026-12-22T21:41:55.000Z",
    branchName: "sf/idempotency-spec",
    baseSha: "a4d91c08ef42",
    headSha: "a4d91c08ef42",
    stats: { filesChanged: 2, insertions: 0, deletions: 0 },
    untrackedFiles: [
      "docs/specs/0014-idempotency-ledger.md",
      "migrations/0014_idempotency_ledger.sql",
    ],
    unifiedDiff: "",
  },
  run_01j9child_003: {
    runId: "run_01j9child_003",
    snapshotKey: "snap_01j9child_003_v1",
    capturedAt: "2026-12-22T21:18:45.000Z",
    branchName: "sf/egress-telemetry-tests",
    baseSha: "f28e71a9bc10",
    headSha: "f28e71a9bc10",
    stats: { filesChanged: 1, insertions: 0, deletions: 0 },
    untrackedFiles: ["test/egress-telemetry.test.ts"],
    unifiedDiff: "",
  },
  run_01j9cloud_004: {
    runId: "run_01j9cloud_004",
    snapshotKey: "snap_01j9cloud_004_v1",
    capturedAt: "2026-12-22T16:38:40.000Z",
    branchName: "sf/stripe-dedupe-fix",
    baseSha: "a4d91c08ef42",
    headSha: "e1984c52ab07",
    stats: { filesChanged: 2, insertions: 4, deletions: 5 },
    untrackedFiles: [],
    unifiedDiff: `diff --git a/src/webhooks/ledger.ts b/src/webhooks/ledger.ts
index 24c87be..4ab03d7 100644
--- a/src/webhooks/ledger.ts
+++ b/src/webhooks/ledger.ts
@@ -1,10 +1,9 @@
 import { db } from "../db";
 
 export const ledger = {
+  /** Returns false when this delivery was already recorded. Safe to call concurrently. */
   async recordDelivery(provider: string, deliveryId: string): Promise<boolean> {
-    const existing = await db.deliveries.find({ provider, deliveryId });
-    if (existing) return false;
-    await db.deliveries.insert({ provider, deliveryId });
-    return true;
+    const inserted = await db.deliveries.insertIfAbsent({ provider, deliveryId });
+    return inserted > 0;
   },
 };
diff --git a/src/webhooks/stripe.ts b/src/webhooks/stripe.ts
index b7fe565..0e68e3f 100644
--- a/src/webhooks/stripe.ts
+++ b/src/webhooks/stripe.ts
@@ -4,7 +4,7 @@ import { queue } from "../queue";
 export async function handleStripeWebhook(deliveryId: string, body: string): Promise<Response> {
   const inserted = await ledger.recordDelivery("stripe", deliveryId);
   if (!inserted) {
-    return new Response("Duplicate delivery", { status: 409 });
+    return Response.json({ ok: true, deduplicated: true });
   }
   await queue.publish("stripe", body);
   return Response.json({ ok: true });`,
  },
};

const SAMPLE_EGRESS_TEST = `import { describe, expect, it } from "bun:test";
import { EgressProxy } from "../src/sandbox/egress-proxy";
import type { AuditEvent } from "../src/telemetry/audit-event";

function setup() {
  const events: AuditEvent[] = [];
  const proxy = new EgressProxy({
    allowedHosts: ["api.anthropic.com"],
    logger: { warn() {} },
    onAuditEvent: (event) => events.push(event),
  });
  return { proxy, events };
}

describe("EgressProxy audit telemetry", () => {
  it("records the host without its path or query", async () => {
    const { proxy, events } = setup();
    const res = await proxy.evaluate("CONNECT", "evil.example.com:443/secret?token=abc");
    expect(res?.status).toBe(403);
    expect(events[0]?.host).toBe("evil.example.com");
  });

  it("blocks IPv6 loopback", async () => {
    const { proxy, events } = setup();
    await proxy.evaluate("CONNECT", "[::1]:8080");
    expect(events[0]?.host).toBe("[::1]");
  });
});
`;

/** The server cuts file contents at 16 KiB, so this is the start of a longer file. */
const SAMPLE_BLOCKED_REQUESTS = Array.from(
  { length: 300 },
  (_, i) => `{"id":${i + 1},"method":"CONNECT","target":"blocked-${i % 17}.example.com:443"}\n`,
)
  .join("")
  .slice(0, 16 * 1024);

function newSampleFile(path: string, preview: string): RunSnapshotFileEntry {
  return { path, kind: "untracked", sizeBytes: preview.length, preview };
}

const RUN_FILES_BY_ID: Record<string, RunFilesResponse> = {
  run_01j9cloud_002: {
    runId: "run_01j9cloud_002",
    snapshotKey: "snap_01j9cloud_002_v2",
    capturedAt: "2026-12-22T21:19:20.000Z",
    files: [
      newSampleFile("test/egress-telemetry.test.ts", SAMPLE_EGRESS_TEST),
      { path: "docs/egress-flow.png", kind: "untracked", sizeBytes: 48_213, isBinary: true },
      {
        path: "test/fixtures/blocked-requests.ndjson",
        kind: "untracked",
        sizeBytes: 61_920,
        preview: SAMPLE_BLOCKED_REQUESTS,
        truncated: true,
      },
    ],
  },
  run_01j9cloud_001: {
    runId: "run_01j9cloud_001",
    snapshotKey: "snap_01j9cloud_001_v3",
    capturedAt: "2026-12-22T18:03:18.000Z",
    files: [
      newSampleFile(
        "src/auth/pkce-cookie.ts",
        `import { decryptState, encryptState } from "../crypto";
import { cookieDefaults } from "../config/cookies";
import { getCookie, serializeCookie } from "./http";

export const PKCE_COOKIE = "sf_pkce_state";
export const PKCE_TTL_SECONDS = 600;

export interface PkceState {
  state: string;
  verifier: string;
  returnTo: string;
}

// AES-256-GCM, HttpOnly, SameSite=Lax
export async function readPkceCookie(req: Request): Promise<PkceState | null> {
  const raw = getCookie(req, PKCE_COOKIE);
  if (!raw) return null;
  return decryptState<PkceState>(raw);
}

export async function writePkceCookie(state: PkceState): Promise<string> {
  return serializeCookie(PKCE_COOKIE, await encryptState(state), {
    ...cookieDefaults,
    maxAge: PKCE_TTL_SECONDS,
  });
}
`,
      ),
      newSampleFile(
        "tests/auth/oauth-pkce.test.ts",
        `import { describe, expect, test } from "bun:test";
import { handleOAuthCallback } from "../../src/auth/oauth-callback";
import { writePkceCookie } from "../../src/auth/pkce-cookie";
import { toRelativePath } from "../../src/auth/redirects";

describe("OAuth callback with PKCE", () => {
  test("rejects a callback without the state cookie", async () => {
    const res = await handleOAuthCallback(new Request("https://shop.test/cb?code=c&state=s"));
    expect(res.status).toBe(400);
  });

  test("rejects a state that doesn't match the cookie", async () => {
    const cookie = await writePkceCookie({ state: "other", verifier: "v", returnTo: "/" });
    const res = await handleOAuthCallback(
      new Request("https://shop.test/cb?code=c&state=s", { headers: { cookie } }),
    );
    expect(res.status).toBe(400);
  });

  test("only redirects within the site", () => {
    expect(toRelativePath("/cart")).toBe("/cart");
    expect(toRelativePath("//evil.example.com")).toBe("/");
  });
});
`,
      ),
    ],
  },
  run_01j9spec_002: {
    runId: "run_01j9spec_002",
    snapshotKey: "snap_01j9spec_002_v1",
    capturedAt: "2026-12-22T21:41:55.000Z",
    files: [
      newSampleFile(
        "docs/specs/0014-idempotency-ledger.md",
        `# Checkout idempotency keys and webhook retry ledger

## Goal

Retrying a checkout request or a webhook delivery never charges a customer twice.

## Approach

- Store the response for each \`Idempotency-Key\` and replay it on a retry.
- Record each webhook delivery once per provider.
- Purge both tables after 30 days, in batches.

## Rollout

1. Run the additive migration. It doesn't lock existing tables.
2. Deploy the API with the ledger switched off.
3. Switch it on for 5% of traffic, then all of it.

## Rollback

Switch the ledger off, then drop both tables.
`,
      ),
      newSampleFile(
        "migrations/0014_idempotency_ledger.sql",
        `CREATE TABLE IF NOT EXISTS idempotency_keys (
  key_hash TEXT PRIMARY KEY,
  endpoint TEXT NOT NULL,
  status_code INTEGER NOT NULL,
  response_body JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS webhook_retry_ledger (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  provider TEXT NOT NULL,
  delivery_id TEXT NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_webhook_retry_provider_delivery
  ON webhook_retry_ledger (provider, delivery_id);
`,
      ),
    ],
  },
  run_01j9child_003: {
    runId: "run_01j9child_003",
    snapshotKey: "snap_01j9child_003_v1",
    capturedAt: "2026-12-22T21:18:45.000Z",
    files: [
      newSampleFile("test/egress-telemetry.test.ts", SAMPLE_EGRESS_TEST),
    ],
  },
  run_01j9cloud_004: {
    runId: "run_01j9cloud_004",
    snapshotKey: "snap_01j9cloud_004_v1",
    capturedAt: "2026-12-22T16:38:40.000Z",
    files: [
    ],
  },
};

export const SAMPLE_TASKS: BlueprintRunListItem[] = [
  {
    task: {
      id: "task_01j9spec_checkout",
      snapshotId: "snap_factory_020_a",
      triggerSource: "github-webhook",
      prompt:
        "Add idempotency keys and webhook retry ledger to checkout payments API\n\nRetried checkouts shouldn't charge twice, and a webhook sent again should be ignored.",
      status: "waiting_on_gate",
      scopeStack: [{ scopePath: [], currentStage: "spec", scopeWorker: "task-worker" }],
      createdAt: "2026-12-22T21:30:00.000Z",
      updatedAt: "2026-12-22T21:42:00.000Z",
    },
    runsCount: 2,
    activeStage: "spec",
    stages: [
      { name: "triage", scopePath: [], visits: 1, runId: "run_01j9spec_001", status: "succeeded", startedAt: "2026-12-22T21:30:05.000Z" },
      { name: "spec", scopePath: [], visits: 1, runId: "run_01j9spec_002", status: "paused_on_gate", startedAt: "2026-12-22T21:35:05.000Z" },
    ],
    agents: [{ harnessType: "claude-code", model: "claude-sonnet-4-6" }],
    openGate: GATE_OPEN_SCHEMA,
    scores: ALL_SAMPLE_SCORES.filter((s) => s.score.blueprintRunId === "task_01j9spec_checkout").map(
      (s) => s.score,
    ),
  },
  {
    task: {
      id: "task_01j9run_egress",
      snapshotId: "snap_factory_020_a",
      triggerSource: "web",
      prompt:
        "Enforce EgressProxy domain allowlist telemetry for Docker sandboxes\n\nRecord every blocked request so we can see what agents try to reach. Don't log query strings or auth headers.",
      status: "running",
      scopeStack: [{ scopePath: [], currentStage: "implement", scopeWorker: "implementer" }],
      createdAt: "2026-12-22T20:00:00.000Z",
      updatedAt: "2026-12-22T21:54:00.000Z",
    },
    runsCount: 3,
    activeStage: "implement",
    stages: [
      { name: "triage", scopePath: [], visits: 1, runId: "run_01j9egress_triage", status: "succeeded", startedAt: "2026-12-22T20:00:05.000Z" },
      { name: "spec", scopePath: [], visits: 1, runId: "run_01j9egress_spec", status: "succeeded", startedAt: "2026-12-22T20:04:10.000Z" },
      { name: "implement", scopePath: [], visits: 1, runId: "run_01j9cloud_002", status: "running", startedAt: "2026-12-22T21:12:08.000Z" },
    ],
    agents: [{ harnessType: "claude-code", model: "claude-sonnet-4-6" }],
    scores: [],
  },
  {
    task: {
      id: "task_01j9done_oauth",
      snapshotId: "snap_factory_020_a",
      triggerSource: "web",
      prompt:
        "Migrate storefront OAuth callback to PKCE with encrypted cookie state\n\nKeep people signed in, and open a PR when the auth tests pass.",
      status: "completed",
      scopeStack: [],
      createdAt: "2026-12-22T16:55:00.000Z",
      updatedAt: "2026-12-22T18:06:00.000Z",
    },
    runsCount: 4,
    stages: [
      { name: "triage", scopePath: [], visits: 1, runId: "run_01j9oauth_triage", status: "succeeded", startedAt: "2026-12-22T16:55:05.000Z" },
      { name: "spec", scopePath: [], visits: 1, runId: "run_01j9oauth_spec", status: "succeeded", startedAt: "2026-12-22T17:01:10.000Z" },
      { name: "implement", scopePath: [], visits: 1, runId: "run_01j9cloud_001", status: "succeeded", startedAt: "2026-12-22T17:20:05.000Z" },
      { name: "handoff", scopePath: [], visits: 1, runId: "run_01j9oauth_handoff", status: "succeeded", startedAt: "2026-12-22T18:03:25.000Z" },
    ],
    agents: [
      { harnessType: "claude-code", model: "claude-sonnet-4-6" },
      { harnessType: "codex", model: "gpt-5-codex" },
    ],
    scores: ALL_SAMPLE_SCORES.filter((s) => s.score.blueprintRunId === "task_01j9done_oauth").map(
      (s) => s.score,
    ),
  },
];

const TASK_DETAILS_BY_ID: Record<string, BlueprintRunDetailResponse> = {
  task_01j9spec_checkout: {
    task: SAMPLE_TASKS[0]!.task,
    stages: SAMPLE_TASKS[0]!.stages,
    runs: [
      {
        id: "run_01j9spec_001",
        blueprintRunId: "task_01j9spec_checkout",
        scopePath: [],
        stageName: "triage",
        title: "Triage checkout idempotency scope",
        workerName: "task-worker",
        harnessType: "claude-code",
        model: "claude-sonnet-4-6",
        status: "succeeded",
        startedAt: "2026-12-22T21:30:05.000Z",
        finishedAt: "2026-12-22T21:34:40.000Z",
      },
      SAMPLE_CLOUD_RUNS.find((r) => r.id === "run_01j9spec_002")!,
    ],
    gates: [GATE_OPEN_SCHEMA],
    events: [...RUN_EVENTS_BY_ID.run_01j9spec_001!, ...RUN_EVENTS_BY_ID.run_01j9spec_002!],
    scores: SAMPLE_TASKS[0]!.scores,
  },
  task_01j9run_egress: {
    task: SAMPLE_TASKS[1]!.task,
    stages: SAMPLE_TASKS[1]!.stages,
    runs: [
      {
        id: "run_01j9egress_triage",
        blueprintRunId: "task_01j9run_egress",
        scopePath: [],
        stageName: "triage",
        workerName: "task-worker",
        harnessType: "claude-code",
        model: "claude-sonnet-4-6",
        status: "succeeded",
        startedAt: "2026-12-22T20:00:05.000Z",
        finishedAt: "2026-12-22T20:04:00.000Z",
      },
      {
        id: "run_01j9egress_spec",
        blueprintRunId: "task_01j9run_egress",
        scopePath: [],
        stageName: "spec",
        workerName: "task-worker",
        harnessType: "claude-code",
        model: "claude-sonnet-4-6",
        status: "succeeded",
        startedAt: "2026-12-22T20:04:10.000Z",
        finishedAt: "2026-12-22T20:11:30.000Z",
      },
      SAMPLE_CLOUD_RUNS.find((r) => r.id === "run_01j9cloud_002")!,
    ],
    gates: [GATE_ANSWERED_EGRESS],
    events: [...RUN_EVENTS_BY_ID.run_01j9egress_triage!, ...RUN_EVENTS_BY_ID.run_01j9egress_spec!, ...RUN_EVENTS_BY_ID.run_01j9cloud_002!],
    scores: [],
  },
  task_01j9done_oauth: {
    task: SAMPLE_TASKS[2]!.task,
    stages: SAMPLE_TASKS[2]!.stages,
    runs: [
      {
        id: "run_01j9oauth_triage",
        blueprintRunId: "task_01j9done_oauth",
        scopePath: [],
        stageName: "triage",
        workerName: "task-worker",
        harnessType: "claude-code",
        model: "claude-sonnet-4-6",
        status: "succeeded",
        startedAt: "2026-12-22T16:55:05.000Z",
        finishedAt: "2026-12-22T17:01:00.000Z",
      },
      {
        id: "run_01j9oauth_spec",
        blueprintRunId: "task_01j9done_oauth",
        scopePath: [],
        stageName: "spec",
        workerName: "task-worker",
        harnessType: "claude-code",
        model: "claude-sonnet-4-6",
        status: "succeeded",
        startedAt: "2026-12-22T17:01:10.000Z",
        finishedAt: "2026-12-22T17:18:30.000Z",
      },
      SAMPLE_CLOUD_RUNS.find((r) => r.id === "run_01j9cloud_001")!,
      {
        id: "run_01j9oauth_handoff",
        blueprintRunId: "task_01j9done_oauth",
        scopePath: [],
        stageName: "handoff",
        workerName: "foreman",
        harnessType: "claude-code",
        model: "claude-sonnet-4-6",
        status: "succeeded",
        startedAt: "2026-12-22T18:03:25.000Z",
        finishedAt: "2026-12-22T18:05:50.000Z",
      },
    ],
    gates: [GATE_ANSWERED_OAUTH],
    events: [...RUN_EVENTS_BY_ID.run_01j9oauth_spec!, ...RUN_EVENTS_BY_ID.run_01j9cloud_001!, ...RUN_EVENTS_BY_ID.run_01j9oauth_handoff!],
    scores: SAMPLE_TASKS[2]!.scores,
  },
};

export const SAMPLE_BENCHMARKS: BenchmarksResponse = {
  suites: [
    {
      slug: "payments-api-reliability",
      name: "Payments API Reliability Suite",
      description:
        "Evaluates coding agents on webhook idempotency, retry backoff, and Postgres migration safety.",
      configurations: [
        { name: "claude-sonnet-4-6" },
        { name: "codex-gpt-5" },
        { name: "gemini-2.5-pro" },
      ],
      tasks: [
        {
          slug: "stripe-dedupe",
          title: "Stripe Webhook Deduplication",
          prompt: "Make webhook ingestion idempotent under concurrent retries.",
          successCriteria: "All concurrency tests pass with zero duplicate ledger rows.",
        },
        {
          slug: "refund-rollback",
          title: "Partial Refund Ledger Rollback",
          prompt: "Ensure failed gateway calls leave ledger balances unchanged.",
          successCriteria: "Transaction isolation tests pass under injected faults.",
        },
        {
          slug: "egress-allowlist",
          title: "EgressProxy Domain Telemetry",
          prompt: "Emit redacted audit events for blocked outbound domains.",
          successCriteria: "No query parameters leaked; CONNECT denials return 403.",
        },
      ],
    },
    {
      slug: "storefront-auth-suite",
      name: "Storefront Auth & Security Suite",
      description: "Verifies PKCE state cookies, CSRF protections, and open-redirect sanitization.",
      configurations: [{ name: "claude-sonnet-4-6" }, { name: "codex-gpt-5" }],
      tasks: [
        {
          slug: "pkce-cookie",
          title: "Encrypted PKCE State Cookie",
          prompt: "Store OAuth verifier in AES-256-GCM HttpOnly cookie.",
          successCriteria: "Tampered cookies rejected with 400 and clean error message.",
        },
      ],
    },
  ],
  runs: [
    {
      benchmarkRun: {
        id: "bmr_01j9pay_001",
        suiteSlug: "payments-api-reliability",
        suiteName: "Payments API Reliability Suite",
        factoryName: "acme-engineering",
        status: "completed",
        createdAt: "2026-12-22T15:00:00.000Z",
        finishedAt: "2026-12-22T15:14:22.000Z",
      },
      trials: [
        {
          id: "tr_1",
          benchmarkRunId: "bmr_01j9pay_001",
          suiteSlug: "payments-api-reliability",
          configName: "claude-sonnet-4-6",
          taskSlug: "stripe-dedupe",
          runId: "run_01j9cloud_002",
          status: "succeeded",
          score: 0.94,
          passed: true,
          rationale: "Passed concurrent duplicate delivery tests on first pass.",
          durationMs: 41200,
          usage: { inputTokens: 32400, outputTokens: 4800 },
          createdAt: "2026-12-22T15:01:00.000Z",
        },
        {
          id: "tr_2",
          benchmarkRunId: "bmr_01j9pay_001",
          suiteSlug: "payments-api-reliability",
          configName: "claude-sonnet-4-6",
          taskSlug: "refund-rollback",
          status: "succeeded",
          score: 0.91,
          passed: true,
          rationale: "Clean savepoint rollback and deterministic error classification.",
          durationMs: 46800,
          usage: { inputTokens: 36100, outputTokens: 5200 },
          createdAt: "2026-12-22T15:02:00.000Z",
        },
        {
          id: "tr_3",
          benchmarkRunId: "bmr_01j9pay_001",
          suiteSlug: "payments-api-reliability",
          configName: "claude-sonnet-4-6",
          taskSlug: "egress-allowlist",
          runId: "run_01j9cloud_002",
          status: "succeeded",
          score: 0.96,
          passed: true,
          rationale: "Zero PII/query leakage; 27/27 sandbox tests green.",
          durationMs: 38900,
          usage: { inputTokens: 29800, outputTokens: 4100 },
          createdAt: "2026-12-22T15:03:00.000Z",
        },
        {
          id: "tr_4",
          benchmarkRunId: "bmr_01j9pay_001",
          suiteSlug: "payments-api-reliability",
          configName: "codex-gpt-5",
          taskSlug: "stripe-dedupe",
          runId: "run_01j9cloud_001",
          status: "succeeded",
          score: 0.92,
          passed: true,
          rationale: "Idempotent UPSERT with clean 200 replay behavior.",
          durationMs: 35400,
          usage: { inputTokens: 28100, outputTokens: 4400 },
          createdAt: "2026-12-22T15:05:00.000Z",
        },
        {
          id: "tr_5",
          benchmarkRunId: "bmr_01j9pay_001",
          suiteSlug: "payments-api-reliability",
          configName: "codex-gpt-5",
          taskSlug: "refund-rollback",
          status: "succeeded",
          score: 0.88,
          passed: true,
          rationale: "Passed rollback suite; minor extra logging left in handler.",
          durationMs: 39200,
          usage: { inputTokens: 31200, outputTokens: 4650 },
          createdAt: "2026-12-22T15:06:00.000Z",
        },
        {
          id: "tr_6",
          benchmarkRunId: "bmr_01j9pay_001",
          suiteSlug: "payments-api-reliability",
          configName: "codex-gpt-5",
          taskSlug: "egress-allowlist",
          runId: "run_01j9child_003",
          status: "succeeded",
          score: 0.93,
          passed: true,
          rationale: "Covered IPv6 loopback and CONNECT proxy edge cases.",
          durationMs: 33800,
          usage: { inputTokens: 26400, outputTokens: 3900 },
          createdAt: "2026-12-22T15:07:00.000Z",
        },
        {
          id: "tr_7",
          benchmarkRunId: "bmr_01j9pay_001",
          suiteSlug: "payments-api-reliability",
          configName: "gemini-2.5-pro",
          taskSlug: "stripe-dedupe",
          status: "succeeded",
          score: 0.86,
          passed: true,
          rationale: "Correct deduplication logic with minor test verbosity.",
          durationMs: 44100,
          usage: { inputTokens: 34500, outputTokens: 5100 },
          createdAt: "2026-12-22T15:09:00.000Z",
        },
        {
          id: "tr_8",
          benchmarkRunId: "bmr_01j9pay_001",
          suiteSlug: "payments-api-reliability",
          configName: "gemini-2.5-pro",
          taskSlug: "refund-rollback",
          status: "failed",
          score: 0.64,
          passed: false,
          rationale: "Missed partial-retry idempotency lock timeout case.",
          durationMs: 51200,
          usage: { inputTokens: 39000, outputTokens: 5900 },
          createdAt: "2026-12-22T15:11:00.000Z",
        },
        {
          id: "tr_9",
          benchmarkRunId: "bmr_01j9pay_001",
          suiteSlug: "payments-api-reliability",
          configName: "gemini-2.5-pro",
          taskSlug: "egress-allowlist",
          status: "succeeded",
          score: 0.89,
          passed: true,
          rationale: "Clean domain allowlist telemetry implementation.",
          durationMs: 42300,
          usage: { inputTokens: 31800, outputTokens: 4300 },
          createdAt: "2026-12-22T15:13:00.000Z",
        },
      ],
      summaryByConfig: [
        {
          configName: "claude-sonnet-4-6",
          total: 3,
          passed: 3,
          failed: 0,
          passRate: 1,
          avgScore: 0.937,
          avgDurationMs: 42300,
          totalInputTokens: 98300,
          totalOutputTokens: 14100,
        },
        {
          configName: "codex-gpt-5",
          total: 3,
          passed: 3,
          failed: 0,
          passRate: 1,
          avgScore: 0.91,
          avgDurationMs: 36133,
          totalInputTokens: 85700,
          totalOutputTokens: 12950,
        },
        {
          configName: "gemini-2.5-pro",
          total: 3,
          passed: 2,
          failed: 1,
          passRate: 0.667,
          avgScore: 0.797,
          avgDurationMs: 45867,
          totalInputTokens: 105300,
          totalOutputTokens: 15300,
        },
      ],
    },
  ],
};

export const SAMPLE_SPEND_ANALYTICS: SpendAnalyticsResponse = {
  totals: {
    totalRuns: 42,
    succeeded: 36,
    failed: 4,
    cancelled: 2,
    inputTokens: 1_842_600,
    outputTokens: 294_180,
    cachedInputTokens: 1_018_400,
    totalCostUsd: 9.84,
  },
  byWorker: [
    {
      workerName: "implementer",
      runs: 22,
      succeeded: 19,
      failed: 3,
      inputTokens: 1_084_200,
      outputTokens: 182_400,
      costUsd: 5.92,
    },
    {
      workerName: "task-worker",
      runs: 14,
      succeeded: 13,
      failed: 1,
      inputTokens: 548_100,
      outputTokens: 82_980,
      costUsd: 2.86,
    },
    {
      workerName: "foreman",
      runs: 6,
      succeeded: 4,
      failed: 0,
      inputTokens: 210_300,
      outputTokens: 28_800,
      costUsd: 1.06,
    },
  ],
  byModel: [
    {
      model: "claude-sonnet-4-6",
      harnessType: "claude-code",
      runs: 19,
      inputTokens: 862_400,
      outputTokens: 138_200,
      costUsd: 4.74,
    },
    {
      model: "gpt-5-codex",
      harnessType: "codex",
      runs: 15,
      inputTokens: 694_100,
      outputTokens: 112_880,
      costUsd: 3.68,
    },
    {
      model: "gemini-2.5-pro",
      harnessType: "gemini-cli",
      runs: 5,
      inputTokens: 198_400,
      outputTokens: 29_100,
      costUsd: 0.96,
    },
    {
      model: "claude-sonnet-4-6",
      harnessType: "opencode",
      runs: 3,
      inputTokens: 87_700,
      outputTokens: 14_000,
      costUsd: 0.46,
    },
  ],
  byDay: [
    { date: "2026-12-16", runs: 4, tokens: 184_200, costUsd: 0.88 },
    { date: "2026-12-17", runs: 6, tokens: 292_400, costUsd: 1.36 },
    { date: "2026-12-18", runs: 5, tokens: 248_900, costUsd: 1.18 },
    { date: "2026-12-19", runs: 8, tokens: 412_600, costUsd: 1.94 },
    { date: "2026-12-20", runs: 4, tokens: 196_100, costUsd: 0.92 },
    { date: "2026-12-21", runs: 7, tokens: 358_780, costUsd: 1.64 },
    { date: "2026-12-22", runs: 8, tokens: 443_800, costUsd: 1.92 },
  ],
};

export const SAMPLE_WEBHOOK_DELIVERIES: WebhookDeliveriesResponse = {
  webhooks: [
    {
      name: "sentry-alerts",
      authMode: "signature",
      signatureScheme: "sentry",
      secretName: "SENTRY_WEBHOOK_SECRET",
      deliveryIdHeader: "sentry-hook-request-id",
      enabled: true,
      endpointPath: "/webhooks/sentry-alerts",
    },
    {
      name: "linear-triage",
      authMode: "signature",
      signatureScheme: "linear",
      secretName: "LINEAR_WEBHOOK_SECRET",
      deliveryIdHeader: "linear-delivery",
      enabled: true,
      endpointPath: "/webhooks/linear-triage",
    },
    {
      name: "release-dispatch",
      authMode: "token",
      secretName: "RELEASE_HOOK_TOKEN",
      deliveryIdHeader: "x-request-id",
      enabled: false,
      endpointPath: "/webhooks/release-dispatch",
    },
  ],
  deliveries: [
    {
      webhookName: "github",
      deliveryId: "gh_deliv_98f2a104c8b1",
      receivedAt: "2026-12-22T21:30:02.000Z",
    },
    {
      webhookName: "sentry-alerts",
      deliveryId: "sentry_req_44c9e2170a",
      receivedAt: "2026-12-22T19:48:11.000Z",
    },
    {
      webhookName: "linear-triage",
      deliveryId: "lin_deliv_7b031f22e9",
      receivedAt: "2026-12-22T18:14:50.000Z",
    },
    {
      webhookName: "github",
      deliveryId: "gh_deliv_51d08e64fa20",
      receivedAt: "2026-12-22T16:54:59.000Z",
    },
  ],
  totalDeliveries: 4,
};

const SAMPLE_FACTORY_YAML = `schemaVersion: "0.2.0"
name: acme-engineering
description: Reference Open Factory Spec v0.2.0 factory for DeepFactory.

codeForges:
  - github

repositories:
  - owner: acme-eng
    name: payments-api
    deferred: true
  - owner: acme-eng
    name: storefront
    deferred: true
  - owner: acme-eng
    name: infra-terraform
    deferred: true

networkPolicy:
  allowedHosts:
    - api.anthropic.com
    - api.openai.com
    - github.com
    - registry.npmjs.org

workerDefaults:
  harness:
    type: claude-code
    model: claude-sonnet-4-6
    reasoningLevel: medium
    auth:
      source: environment
  runner: linux-standard

blueprint:
  worker: foreman
  start:
    to: triage
  stages:
    triage:
      worker: task-worker
      to:
        - stage: spec
          when: Change spans multiple services or modifies a schema.
        - stage: implement
          when: Well-defined single-service change.
    spec:
      worker: task-worker
      prompt:
        file: stages/spec.md
      gates:
        schema_signoff:
          when: Modifies a database schema or public API contract.
          prompt: Review technical spec and confirm schema/API safety.
          outputs: "'approved' or 'revise' with feedback."
      to:
        - stage: implement
          when: Approved.
    implement:
      worker: implementer
      to: handoff
    handoff:
      worker: foreman
      to: end
`;

const SAMPLE_IMPLEMENTER_YAML = `name: implementer
role: engineer
runner: linux-standard
harness:
  type: codex
  model: gpt-5-codex
  reasoningLevel: medium
  auth:
    source: environment
secrets:
  - NPM_READ_TOKEN
  - GITHUB_TOKEN
skills:
  - tdd-verification
  - migration-safety
`;

const SAMPLE_SPEC_STAGE_MD = `# Technical Specification Stage

Produce a concise RFC before implementation begins:

1. **Problem & Constraints** — Scope impacted repos, schemas, and invariants.
2. **Migration Plan** — Include zero-downtime DDL and explicit rollback SQL.
3. **Verification Matrix** — Enumerate unit, integration, and security tests.
`;

const SAMPLE_SCORER_YAML = `name: Implementation Code Quality
slug: implementation-code-quality
model: claude-haiku-4-5
passingScore: 0.8
samplingRate: 1.0
rubric: |
  Verify tests cover edge cases, changes stay scoped to the task, and no secrets or unsafe URL schemes are introduced.
`;

const SAMPLE_WEBHOOK_YAML = `name: sentry-alerts
enabled: true
auth:
  mode: signature
  scheme: sentry
  secret: SENTRY_WEBHOOK_SECRET
  deliveryIdHeader: sentry-hook-request-id
`;

export const SAMPLE_FACTORY_FILES: FactoryFilesResponse = {
  factoryName: "acme-engineering",
  rootDir: "/factory/acme-engineering",
  files: [
    {
      path: "factory.yaml",
      category: "manifest",
      language: "yaml",
      sizeBytes: SAMPLE_FACTORY_YAML.length,
      content: SAMPLE_FACTORY_YAML,
    },
    {
      path: "workers/implementer.yaml",
      category: "worker",
      language: "yaml",
      sizeBytes: SAMPLE_IMPLEMENTER_YAML.length,
      content: SAMPLE_IMPLEMENTER_YAML,
    },
    {
      path: "stages/spec.md",
      category: "stage",
      language: "markdown",
      sizeBytes: SAMPLE_SPEC_STAGE_MD.length,
      content: SAMPLE_SPEC_STAGE_MD,
    },
    {
      path: "scorers/implementation-code-quality.yaml",
      category: "scorer",
      language: "yaml",
      sizeBytes: SAMPLE_SCORER_YAML.length,
      content: SAMPLE_SCORER_YAML,
    },
    {
      path: "webhooks/sentry-alerts.yaml",
      category: "webhook",
      language: "yaml",
      sizeBytes: SAMPLE_WEBHOOK_YAML.length,
      content: SAMPLE_WEBHOOK_YAML,
    },
  ],
};

/** Adds the worker sessions shown under a sample task, worked out from its runs. */
function withSampleSessions(detail: BlueprintRunDetailResponse): BlueprintRunDetailResponse {
  const runs = detail.runs;
  if (runs.length === 0) return detail;
  const rootWorker = "foreman";
  const rootId = `sess-sample-${detail.task.id}-root`;
  const root: BlueprintRunSessionSummary = {
    id: rootId,
    workerName: rootWorker,
    isRoot: true,
    scopePath: [],
    stageNames: [],
    status: "idle",
    tokens: 0,
    costUsd: 0,
    startedAt: detail.task.createdAt,
    updatedAt: detail.task.createdAt,
  };
  const byWorker = new Map<string, BlueprintRunSessionSummary>([
    [rootWorker, root],
  ]);
  const sessionByRun = new Map<string, string>();
  const sessionRuns = new Map<string, RunRecord[]>();
  for (const run of runs) {
    const worker = run.workerName || rootWorker;
    let session = byWorker.get(worker);
    if (!session) {
      session = {
        id: `sess-sample-${detail.task.id}-${worker}`,
        workerName: worker,
        parentSessionId: rootId,
        scopePath: run.scopePath ?? [],
        stageNames: [],
        status: "idle",
        tokens: 0,
        costUsd: 0,
        startedAt: run.startedAt ?? detail.task.createdAt,
        updatedAt: run.updatedAt ?? run.finishedAt ?? run.startedAt ?? detail.task.createdAt,
      };
      byWorker.set(worker, session);
    }
    sessionByRun.set(run.id, session.id);
    sessionRuns.set(session.id, [...(sessionRuns.get(session.id) ?? []), run]);
  }
  const gatesByRun = new Map<string, GateRecord[]>();
  for (const gate of detail.gates) {
    gatesByRun.set(gate.runId, [...(gatesByRun.get(gate.runId) ?? []), gate]);
  }
  const sessions = [...byWorker.values()].map((session) => {
    const own = sessionRuns.get(session.id) ?? [];
    const stageNames: string[] = [];
    for (const run of own) {
      if (run.stageName && !stageNames.includes(run.stageName)) stageNames.push(run.stageName);
    }
    const latest = own.at(-1);
    const waiting = own.some(
      (run) =>
        run.status === "paused_on_gate" ||
        gatesByRun.get(run.id)?.some((gate) => gate.status === "open"),
    );
    const running = own.some((run) => run.status === "running" || run.status === "queued");
    const tokens = own.reduce(
      (sum, run) => sum + (run.usage?.inputTokens ?? 0) + (run.usage?.outputTokens ?? 0),
      0,
    );
    const costUsd = own.reduce((sum, run) => sum + (run.usage?.costUsd ?? 0), 0);
    const updatedAt = own.reduce(
      (latest, run) => {
        const at = run.updatedAt ?? run.finishedAt ?? run.startedAt ?? latest;
        return at > latest ? at : latest;
      },
      session.startedAt,
    );
    return {
      ...session,
      ...(latest ? { latestRunId: latest.id } : {}),
      ...(latest ? { harnessType: latest.harnessType } : {}),
      ...(latest?.model ? { model: latest.model } : {}),
      stageNames,
      status: running ? ("running" as const) : waiting ? ("waiting_on_gate" as const) : ("idle" as const),
      tokens,
      costUsd,
      updatedAt,
    };
  });
  return {
    ...detail,
    runs: runs.map((run) => ({ ...run, sessionId: run.sessionId ?? sessionByRun.get(run.id) })),
    sessions,
  };
}

export function getSampleTaskDetail(blueprintRunId: string): BlueprintRunDetailResponse | null {
  const detail = TASK_DETAILS_BY_ID[blueprintRunId];
  return detail ? withSampleSessions(detail) : null;
}

const SAMPLE_INLINE_SUBAGENTS: Record<string, InlineSubagentRecord[]> = {
  run_01j9cloud_002: [
    {
      id: "sub_01j9a7c3",
      parentRunId: "run_01j9cloud_002",
      mode: "inline",
      title: "Add IPv6/CONNECT cases to egress audit tests",
      prompt:
        "Add IPv6 and CONNECT denial cases to the egress audit test helper, run the tests, and summarize the new coverage.",
      workerName: "implementer",
      harnessType: "claude-code",
      model: "claude-sonnet-4-6",
      reasoningLevel: "medium",
      status: "succeeded",
      startedAt: "2026-12-22T21:20:00.000Z",
      finishedAt: "2026-12-22T21:23:10.000Z",
      durationMs: 190000,
      harnessSessionId: "sess_sub_7a31",
      summary: "Added 3 cases for IPv6, CONNECT denial and query-string redaction; all pass.",
      usage: { inputTokens: 14200, outputTokens: 2100, cachedInputTokens: 6000, costUsd: 0.071 },
    },
  ],
};

export function getSampleRunDetail(runId: string): RunDetailResponse | null {
  const run = SAMPLE_CLOUD_RUNS.find((r) => r.id === runId);
  if (!run) return null;
  const messages = RUN_MESSAGES_BY_ID[runId] ?? [];
  const events = RUN_EVENTS_BY_ID[runId] ?? [];
  const scores = ALL_SAMPLE_SCORES.filter((item) => item.score.runId === runId).map(
    (item) => item.score,
  );
  const children = SAMPLE_CLOUD_RUNS.filter((r) => r.parentRunId === runId);
  const subagents = SAMPLE_INLINE_SUBAGENTS[runId] ?? [];
  const mailbox = MAILBOX_BY_RUN_ID[runId] ?? [];
  return {
    run,
    messages,
    eventsCount: events.length,
    scores,
    children,
    subagents,
    mailbox,
    workflowJobs: WORKFLOW_JOBS_BY_RUN_ID[runId] ?? [],
  };
}

export function getSampleRunEvents(runId: string): EventRecord[] {
  return RUN_EVENTS_BY_ID[runId] ?? [];
}

export function getSampleRunDiff(runId: string): RunDiffResponse {
  return (
    RUN_DIFFS_BY_ID[runId] ?? {
      runId,
      snapshotKey: null,
      stats: { filesChanged: 0, insertions: 0, deletions: 0 },
      unifiedDiff: "",
      untrackedFiles: [],
    }
  );
}

export function getSampleRunFiles(runId: string): RunFilesResponse {
  return (
    RUN_FILES_BY_ID[runId] ?? {
      runId,
      snapshotKey: null,
      files: [],
    }
  );
}

export function getSampleRunFactory(): RunFactoryResponse {
  return {
    snapshotId: "snap_factory_020_a",
    sourceKind: "server",
    factory: SAMPLE_FACTORY.factory,
    blueprintGraph: SAMPLE_FACTORY.blueprintGraph,
    files: SAMPLE_FACTORY_FILES.files,
    filesAvailable: true,
  };
}

export const SAMPLE_REPO_SECRETS: RepoSecretsListResponse = {
  repos: [
    {
      repo: { codeForge: "github", owner: "acme-eng", name: "payments-api" },
      secrets: ["NPM_READ_TOKEN"],
    },
    {
      repo: { codeForge: "github", owner: "acme-eng", name: "storefront" },
      secrets: ["NPM_READ_TOKEN", "STAGING_PREVIEW_KEY"],
    },
  ],
  forges: ["github", "gitlab", "azure-devops"],
  repoFactoriesEnabled: true,
};

export const SAMPLE_NOTIFICATION_SUBSCRIPTIONS: NotificationSubscription[] = [
  {
    id: "nsub_sample_t3",
    factoryId: "ws-sample-storefront",
    kind: "t3code",
    name: "Coordinator wake",
    url: "https://t3code.example.com/webhooks/deepfactory",
    format: "t3code",
    events: ["run_updated", "gate_opened", "question_opened", "task_updated"],
    enabled: true,
    hasSecret: true,
    secretLast4: "7qk2",
    createdBy: "ada",
    createdAt: "2026-12-23T09:00:00.000Z",
    updatedAt: "2026-12-23T09:15:00.000Z",
    deliverySummary: { total: 3, pending: 0, delivered: 3, failed: 0, dead: 0 },
    lastDelivery: {
      id: "ndlv_sample_3",
      eventType: "gate_opened",
      status: "delivered",
      httpStatus: 202,
      attempt: 0,
      error: null,
      responseMs: 184,
      createdAt: "2026-12-23T09:14:42.000Z",
      deliveredAt: "2026-12-23T09:14:42.184Z",
    },
  },
  {
    id: "nsub_sample_teams",
    factoryId: "ws-sample-storefront",
    kind: "teams",
    name: "Platform gates",
    url: "https://teams.example.com/webhook/abc?[REDACTED]",
    format: "teams",
    events: ["gate_opened", "run_updated"],
    enabled: true,
    hasSecret: false,
    secretLast4: null,
    createdBy: "ada",
    createdAt: "2026-12-22T10:00:00.000Z",
    updatedAt: "2026-12-22T10:00:00.000Z",
    deliverySummary: { total: 2, pending: 0, delivered: 1, failed: 1, dead: 0 },
    lastDelivery: {
      id: "ndlv_sample_teams_2",
      eventType: "run_updated",
      status: "failed",
      httpStatus: 500,
      attempt: 1,
      error: "HTTP 500: upstream timeout",
      responseMs: 10000,
      createdAt: "2026-12-23T09:10:00.000Z",
      deliveredAt: null,
    },
  },
];

export const SAMPLE_NOTIFICATION_DELIVERIES: Record<string, NotificationDelivery[]> = {
  nsub_sample_t3: [
    {
      id: "ndlv_sample_3",
      subscriptionId: "nsub_sample_t3",
      factoryId: "ws-sample-storefront",
      eventId: "evt_sample_gate",
      eventType: "gate_opened",
      payloadJson: JSON.stringify({
        id: "evt_sample_gate",
        type: "gate_opened",
        factoryId: "ws-sample-storefront",
        sequence: 18,
        data: { gateId: "gate-9", gateName: "Approve release", question: "Ready to ship?" },
      }),
      status: "delivered",
      attempt: 0,
      httpStatus: 202,
      error: null,
      responseMs: 184,
      nextAttemptAt: null,
      createdAt: "2026-12-23T09:14:42.000Z",
      deliveredAt: "2026-12-23T09:14:42.184Z",
    },
    {
      id: "ndlv_sample_2",
      subscriptionId: "nsub_sample_t3",
      factoryId: "ws-sample-storefront",
      eventId: "evt_sample_run",
      eventType: "run_updated",
      payloadJson: JSON.stringify({
        id: "evt_sample_run",
        type: "run_updated",
        factoryId: "ws-sample-storefront",
        sequence: 17,
        data: { runId: "run_01j9cloud_002", status: "succeeded", title: "Harden egress telemetry" },
      }),
      status: "delivered",
      attempt: 0,
      httpStatus: 202,
      error: null,
      responseMs: 212,
      nextAttemptAt: null,
      createdAt: "2026-12-23T09:05:10.000Z",
      deliveredAt: "2026-12-23T09:05:10.212Z",
    },
  ],
  nsub_sample_teams: [
    {
      id: "ndlv_sample_teams_2",
      subscriptionId: "nsub_sample_teams",
      factoryId: "ws-sample-storefront",
      eventId: "evt_sample_run_teams",
      eventType: "run_updated",
      payloadJson: JSON.stringify({ id: "evt_sample_run_teams", type: "run_updated", data: {} }),
      status: "failed",
      attempt: 1,
      httpStatus: 500,
      error: "HTTP 500: upstream timeout",
      responseMs: 10000,
      nextAttemptAt: "2026-12-23T09:10:10.000Z",
      createdAt: "2026-12-23T09:10:00.000Z",
      deliveredAt: null,
    },
    {
      id: "ndlv_sample_teams_1",
      subscriptionId: "nsub_sample_teams",
      factoryId: "ws-sample-storefront",
      eventId: "evt_sample_gate_teams",
      eventType: "gate_opened",
      payloadJson: JSON.stringify({ id: "evt_sample_gate_teams", type: "gate_opened", data: {} }),
      status: "delivered",
      attempt: 0,
      httpStatus: 200,
      error: null,
      responseMs: 143,
      nextAttemptAt: null,
      createdAt: "2026-12-23T08:30:00.000Z",
      deliveredAt: "2026-12-23T08:30:00.143Z",
    },
  ],
};

export const SAMPLE_PROVIDERS: ProvidersListResponse = {
  providers: [
    {
      id: "anthropic",
      label: "Anthropic",
      kind: "model-provider",
      envVar: "ANTHROPIC_API_KEY",
      source: "stored",
      masked: "••••7Qk2",
      status: "error",
      lastTestedAt: "2026-12-26T22:10:12.017Z",
      lastError: "Invalid API key (HTTP 401)",
      addedBy: "ada",
      addedAt: "2026-12-26T22:04:41.000Z",
      defaultModel: null,
      isDefault: false,
      unlocks: ["claude-code", "opencode", "pi"],
      testable: true,
      hasModelCatalogue: true,
    },
    {
      id: "openai",
      label: "OpenAI",
      kind: "model-provider",
      envVar: "OPENAI_API_KEY",
      source: "env",
      masked: null,
      status: null,
      lastTestedAt: null,
      lastError: null,
      addedBy: null,
      addedAt: null,
      defaultModel: "gpt-5.4",
      isDefault: false,
      unlocks: ["codex", "opencode", "pi"],
      testable: true,
      hasModelCatalogue: true,
    },
    {
      id: "google",
      label: "Google Gemini",
      kind: "model-provider",
      envVar: "GEMINI_API_KEY",
      source: "none",
      masked: null,
      status: null,
      lastTestedAt: null,
      lastError: null,
      addedBy: null,
      addedAt: null,
      defaultModel: null,
      isDefault: false,
      unlocks: ["gemini-cli", "opencode", "pi"],
      testable: true,
      hasModelCatalogue: true,
    },
    {
      id: "openrouter",
      label: "OpenRouter",
      kind: "model-provider",
      envVar: "OPENROUTER_API_KEY",
      source: "none",
      masked: null,
      status: null,
      lastTestedAt: null,
      lastError: null,
      addedBy: null,
      addedAt: null,
      defaultModel: null,
      isDefault: false,
      unlocks: ["opencode", "pi"],
      testable: true,
      hasModelCatalogue: true,
    },
    {
      id: "deepseek",
      label: "DeepSeek",
      kind: "model-provider",
      envVar: "DEEPSEEK_API_KEY",
      source: "stored",
      masked: "••••9f3c",
      status: "ok",
      lastTestedAt: "2026-12-26T22:10:12.017Z",
      lastError: null,
      addedBy: "ada",
      addedAt: "2026-12-26T22:10:04.512Z",
      defaultModel: "deepseek-flash",
      isDefault: true,
      unlocks: ["opencode", "pi"],
      testable: true,
      hasModelCatalogue: true,
    },
    {
      id: "github",
      label: "GitHub",
      kind: "service",
      envVar: "GITHUB_TOKEN",
      source: "env",
      masked: null,
      status: null,
      lastTestedAt: null,
      lastError: null,
      addedBy: null,
      addedAt: null,
      defaultModel: null,
      isDefault: false,
      unlocks: [],
      testable: true,
      hasModelCatalogue: false,
    },
    {
      id: "npm",
      label: "npm registry",
      kind: "service",
      envVar: "NPM_READ_TOKEN",
      source: "none",
      masked: null,
      status: null,
      lastTestedAt: null,
      lastError: null,
      addedBy: null,
      addedAt: null,
      defaultModel: null,
      isDefault: false,
      unlocks: [],
      testable: false,
      hasModelCatalogue: false,
    },
    {
      id: "computesdk",
      label: "ComputeSDK",
      kind: "sandbox",
      envVar: "COMPUTESDK_API_KEY",
      source: "none",
      masked: null,
      status: null,
      lastTestedAt: null,
      lastError: null,
      addedBy: null,
      addedAt: null,
      defaultModel: null,
      isDefault: false,
      unlocks: [],
      testable: true,
      hasModelCatalogue: false,
    },
  ],
  defaults: {
    harness: "pi",
    provider: "deepseek",
    model: "deepseek-flash",
    modelString: "deepseek/deepseek-flash",
  },
  harnesses: [
    { id: "claude-code", name: "Claude Code", providers: ["anthropic"], available: true },
    { id: "codex", name: "Codex", providers: ["openai"], available: true },
    { id: "gemini-cli", name: "Gemini CLI", providers: ["google"], available: false },
    {
      id: "opencode",
      name: "OpenCode",
      providers: ["anthropic", "openai", "google", "openrouter", "deepseek"],
      available: true,
    },
    {
      id: "pi",
      name: "Pi",
      providers: ["anthropic", "openai", "google", "openrouter", "deepseek"],
      available: true,
    },
    { id: "mock", name: "Practice agent", providers: [], available: true },
  ],
};

export const SAMPLE_PROVIDER_MODELS: Record<string, ProviderModelsResponse> = {
  anthropic: {
    provider: "anthropic",
    source: "builtin",
    fetchedAt: "2026-12-26T22:12:00.000Z",
    fallbackReason: "Sample data has no live provider to ask.",
    models: [{ id: "claude-sonnet-4-6" }, { id: "claude-opus-4-6" }, { id: "claude-haiku-4-5" }],
  },
  openai: {
    provider: "openai",
    source: "builtin",
    fetchedAt: "2026-12-26T22:12:00.000Z",
    fallbackReason: "Sample data has no live provider to ask.",
    models: [{ id: "gpt-5.4" }, { id: "gpt-5.5" }, { id: "gpt-5.4-mini" }, { id: "gpt-5.3-codex" }],
  },
  google: {
    provider: "google",
    source: "builtin",
    fetchedAt: "2026-12-26T22:12:00.000Z",
    fallbackReason: "Sample data has no live provider to ask.",
    models: [
      { id: "gemini-3.8-flash" },
      { id: "gemini-3.7-flash" },
      { id: "gemini-3.1-pro-preview" },
      { id: "gemini-2.5-flash" },
    ],
  },
  openrouter: {
    provider: "openrouter",
    source: "builtin",
    fetchedAt: "2026-12-26T22:12:00.000Z",
    fallbackReason: "Sample data has no live provider to ask.",
    models: [
      { id: "deepseek/deepseek-v4.1-flash" },
      { id: "anthropic/claude-sonnet-4.6" },
      { id: "openai/gpt-5.4" },
    ],
  },
  deepseek: {
    provider: "deepseek",
    source: "builtin",
    fetchedAt: "2026-12-26T22:12:00.000Z",
    fallbackReason: "Sample data has no live provider to ask.",
    models: [{ id: "deepseek-flash" }, { id: "deepseek-v4-flash" }, { id: "deepseek-v4-pro" }],
  },
};

export const SAMPLE_ONBOARDING: OnboardingStatus = {
  authEnabled: false,
  required: false,
  showBanner: false,
  canManage: true,
  status: "done",
  step: "done",
  hasStoredCredential: true,
  hasEnvCredential: true,
  configuredProviders: 4,
};

export const SAMPLE_ORGANIZATIONS: OrganizationRecord[] = [
  {
    id: "org-sample-acme",
    name: "Acme Engineering",
    slug: "acme",
    createdAt: "2026-12-01T08:00:00.000Z",
    updatedAt: "2026-12-01T08:00:00.000Z",
    role: "owner",
  },
];

export const SAMPLE_TEAMS: TeamRecord[] = [
  {
    id: "team-sample-platform",
    organizationId: "org-sample-acme",
    name: "Platform",
    memberCount: 2,
    createdAt: "2026-12-01T08:05:00.000Z",
    updatedAt: "2026-12-01T08:05:00.000Z",
    role: "admin",
  },
  {
    id: "team-sample-research",
    organizationId: "org-sample-acme",
    name: "Research",
    memberCount: 1,
    createdAt: "2026-12-01T08:06:00.000Z",
    updatedAt: "2026-12-01T08:06:00.000Z",
    role: "member",
  },
];

export const SAMPLE_WORKSPACES: FactorySummaryItem[] = [
  {
    factory: {
      id: "ws-sample-private",
      name: "scratchpad",
      kind: "private",
      ownerUserId: "usr_sample_ada",
      goal: "Private notes and experiments.",
      definitionMode: "auto",
      definitionName: "acme-engineering",
      repos: [],
      status: "active",
      version: 1,
      wakeCountWindow: 0,
      createdAt: "2026-12-01T08:00:00.000Z",
      updatedAt: "2026-12-01T08:00:00.000Z",
    },
    activeRunsCount: 0,
    activeBlueprintRunsCount: 0,
    openGatesCount: 0,
  },
  {
    factory: {
      id: "ws-sample-storefront",
      name: "storefront",
      organizationId: "org-sample-acme",
      teamId: "team-sample-platform",
      ownerUserId: "usr_sample_ada",
      kind: "shared",
      goal: "Coordinate checkout migration, EgressProxy hardening, and OAuth cleanup.",
      instructions:
        "Prefer small focused PRs with unit tests. Route schema migrations through the Blueprint for signoff.",
      definitionMode: "auto",
      definitionName: "acme-engineering",
      repos: [
        { codeForge: "github", owner: "acme-eng", name: "storefront", baseBranch: "main" },
        { codeForge: "github", owner: "acme-eng", name: "payments-api", baseBranch: "main" },
      ],
      status: "active",
      version: 3,
      lastWakeAt: "2026-12-23T09:15:00.000Z",
      wakeCountWindow: 4,
      wakeWindowStartedAt: "2026-12-23T09:00:00.000Z",
      createdAt: "2026-12-22T08:00:00.000Z",
      updatedAt: "2026-12-23T09:15:00.000Z",
    },
    activeRunsCount: 1,
    activeBlueprintRunsCount: 2,
    openGatesCount: 1,
  },
  {
    factory: {
      id: "ws-sample-notes",
      name: "architecture-notes",
      organizationId: "org-sample-acme",
      teamId: "team-sample-research",
      ownerUserId: "usr_sample_ada",
      kind: "shared",
      goal: "Zero-repo research & planning factory for Q1 platform RFCs.",
      definitionMode: "server",
      definitionName: "acme-engineering",
      repos: [],
      status: "active",
      version: 1,
      wakeCountWindow: 1,
      createdAt: "2026-12-22T12:00:00.000Z",
      updatedAt: "2026-12-22T12:30:00.000Z",
    },
    activeRunsCount: 0,
    activeBlueprintRunsCount: 0,
    openGatesCount: 0,
  },
];

const SAMPLE_WORKSPACE_MESSAGES: Record<string, FactoryMessageRecord[]> = {
  "ws-sample-storefront": [
    {
      id: "wmsg_sample_01",
      factoryId: "ws-sample-storefront",
      seq: 1,
      role: "user",
      content:
        "Kick off the checkout currency schema migration via Blueprint, and start a standalone worker to harden EgressProxy.",
      createdAt: "2026-12-23T08:55:00.000Z",
    },
    {
      id: "wmsg_sample_02",
      factoryId: "ws-sample-storefront",
      seq: 2,
      role: "assistant",
      content:
        "Started both in parallel so you can keep messaging here while they run:\n\n- **Checkout currency migration** is running through the Blueprint so the `schema_signoff` gate catches migration review.\n- **EgressProxy hardening** is running as an independent background worker.",
      toolCalls: [
        {
          id: "tc_sample_bp",
          name: "start_blueprint_run",
          arguments: { prompt: "Add multi-currency checkout schema migration" },
          ok: true,
          resultSummary: JSON.stringify({
            task: { id: "task_01j9spec_checkout", status: "waiting_on_gate" },
          }),
        },
        {
          id: "tc_sample_run",
          name: "spawn_worker_run",
          arguments: { worker: "implementer", prompt: "Enforce EgressProxy allowlist" },
          ok: true,
          resultSummary: JSON.stringify({
            run: { id: "run_01j9cloud_000", workerName: "implementer", status: "succeeded" },
          }),
        },
      ],
      triggerEventIds: ["evt_sample_01"],
      createdAt: "2026-12-23T08:55:04.000Z",
    },
    {
      id: "wmsg_sample_03",
      factoryId: "ws-sample-storefront",
      seq: 3,
      role: "assistant",
      content:
        "Update from factory background work:\n- Blueprint Run `task_01j9spec_checkout` opened human approval gate `schema_signoff`. Review the proposed migration diff and approve below when ready.\n- Agent Run `run_01j9cloud_000` finished and opened PR #42.",
      triggerEventIds: ["evt_sample_02", "evt_sample_03"],
      createdAt: "2026-12-23T09:15:00.000Z",
    },
  ],
  "ws-sample-notes": [
    {
      id: "wmsg_sample_notes_01",
      factoryId: "ws-sample-notes",
      seq: 1,
      role: "assistant",
      content:
        "Factory Manager is ready for zero-repo research, planning, and cross-team RFC coordination. Ask a question anytime.",
      createdAt: "2026-12-22T12:00:05.000Z",
    },
  ],
};

export function getSampleWorkspaceDetail(factoryId: string): FactoryDetailResponse | null {
  const summary = SAMPLE_WORKSPACES.find((item) => item.factory.id === factoryId);
  if (!summary) return null;
  if (factoryId === "ws-sample-storefront") {
    const linkedTasks = SAMPLE_TASKS.filter((item) =>
      ["task_01j9spec_checkout", "task_01j9run_egress"].includes(item.task.id),
    ).map((item) => ({ ...item.task, factoryId }));
    const linkedRuns = SAMPLE_CLOUD_RUNS.filter((run) =>
      ["run_01j9cloud_000", "run_01j9cloud_002", "run_01j9cloud_004"].includes(run.id),
    ).map((run) => ({ ...run, factoryId }));
    const taskIds = new Set(linkedTasks.map((t) => t.id));
    const linkedGates = SAMPLE_OPEN_GATES.filter((g) => taskIds.has(g.gate.blueprintRunId)).map(
      (g) => g.gate,
    );
    return {
      factory: summary.factory,
      effectiveFactory: {
        source: "organization",
        reason:
          "Factory definition mode is 'auto' (repository Factory definition applies when present); server fallback: Using the organization default Factory definition 'acme-engineering' for 'Acme Engineering'.",
        factoryName: "acme-engineering",
        factorySnapshotId: "snap-sample-org-default",
        factoryId,
        organizationId: summary.factory.organizationId,
        teamId: summary.factory.teamId,
        definitionMode: summary.factory.definitionMode,
        definitionName: summary.factory.definitionName,
      },
      role: "owner",
      managerContext: {
        factoryId,
        userId: "usr_sample_ada",
        preferences: {
          privateInstructions: "Focus on migration risk and PR review follow-ups.",
          includeSharedLibrary: true,
        },
        sessionSummary: "Checkout migration waiting at schema_signoff; EgressProxy hardening review queued.",
        createdAt: "2026-12-22T08:00:00.000Z",
        updatedAt: "2026-12-23T09:15:00.000Z",
      },
      messages: SAMPLE_WORKSPACE_MESSAGES[factoryId] ?? [],
      runs: linkedRuns,
      blueprintRuns: linkedTasks,
      gates: linkedGates,
    };
  }
  return {
    factory: summary.factory,
    effectiveFactory: summary.factory.organizationId
      ? {
          source: "organization",
          reason: `Factory definition mode is '${summary.factory.definitionMode}'; using the organization default Factory definition 'acme-engineering' for 'Acme Engineering'.`,
          factoryName: "acme-engineering",
          factorySnapshotId: "snap-sample-org-default",
          factoryId,
          organizationId: summary.factory.organizationId,
          ...(summary.factory.teamId ? { teamId: summary.factory.teamId } : {}),
        }
      : {
          source: "instance",
          reason:
            "No organization is associated with this Factory; using the server default Factory definition 'acme-engineering'.",
          factoryName: "acme-engineering",
          factoryId,
        },
    role: "owner",
    managerContext: {
      factoryId,
      userId: "usr_sample_ada",
      preferences: { includeSharedLibrary: true },
      createdAt: summary.factory.createdAt,
      updatedAt: summary.factory.updatedAt,
    },
    messages: SAMPLE_WORKSPACE_MESSAGES[factoryId] ?? [],
    runs: [],
    blueprintRuns: [],
    gates: [],
  };
}

const WORKFLOW_JOBS_BY_RUN_ID: Record<string, WorkflowJobRecord[]> = {
  run_01j9cloud_000: [
    {
      id: "wfj_01j9wf",
      planRevision: 1,
      status: "completed",
      script:
        "phase(\"Fan-out review\");\nconst reviews = await parallel([agent({ worker: \"reviewer\", title: \"Review auth guardrails\", prompt: \"Review packages/core/src/auth-guardrails.ts\" }), agent({ worker: \"verifier\", title: \"Verify finding F-1\", prompt: \"Independently verify finding F-1\" })]);\nreturn { reviews };",
      args: { target: "packages/core/src/auth-guardrails.ts" },
      limits: { maxAgents: 3, maxParallel: 2 },
      graph: {
        phases: [
          { id: "review", title: "Fan-out review" },
          { id: "apply", title: "Apply confirmed fix" },
        ],
        nodes: [
          {
            id: "review",
            worker: "reviewer",
            title: "Review auth guardrails",
            phase: "review",
            kind: "agent",
            notes: "Read-only review with structured findings",
          },
          {
            id: "verify",
            worker: "verifier",
            title: "Verify finding F-1",
            phase: "review",
            kind: "verify",
            notes: "Independently confirm or refute F-1",
          },
          {
            id: "apply",
            worker: "implementer",
            title: "Apply guardrail fix",
            phase: "apply",
            kind: "agent",
            notes: "Applies the confirmed fix to the root workspace",
          },
        ],
        edges: [
          { id: "review-apply", from: "review", to: "apply", kind: "next" },
          { id: "verify-apply", from: "verify", to: "apply", kind: "next" },
        ],
      },
      workers: [
        {
          name: "reviewer",
          description: "Reviews the diff and reports structured findings.",
          systemPrompt:
            "Review the diff carefully and report only concrete, reproducible findings. Return JSON matching the provided schema.",
          role: "review",
          harness: "pi",
          model: "deepseek/deepseek-flash",
          reasoningLevel: "medium",
          skills: ["deepfactory-conventions"],
          applyChanges: false,
        },
        {
          name: "verifier",
          description: "Independently verifies each candidate finding.",
          systemPrompt:
            "Confirm or refute each finding with evidence from the code and tests. Return a short verdict.",
          role: "verify",
          harness: "pi",
          model: "deepseek/deepseek-flash",
          skills: ["sandbox-tooling"],
          applyChanges: false,
        },
        {
          name: "implementer",
          description: "Applies the confirmed fix to the root workspace.",
          systemPrompt:
            "Apply only the scoped fix and tests to the root workspace, leaving unrelated files untouched.",
          role: "implement",
          harness: "pi",
          model: "deepseek/deepseek-flash",
          reasoningLevel: "high",
          skills: ["deepfactory-conventions"],
          applyChanges: true,
        },
      ],
      steps: [
        {
          id: "wfs_01j9wf_0",
          ordinal: 0,
          callHash: "wfhash0",
          workerName: "reviewer",
          title: "Review auth guardrails",
          nodeId: "review",
          prompt:
            "Review packages/core/src/auth-guardrails.ts for auth bypass or redaction gaps. Return structured findings.",
          schema: {
            type: "object",
            required: ["verdict", "findings"],
            properties: { verdict: { type: "string" }, findings: { type: "array" } },
          },
          changes: "none",
          childRunId: "run_01j9wf_child_001",
          status: "succeeded",
          result: {
            verdict: "approve_with_findings",
            findings: [
              {
                id: "F-1",
                severity: "medium",
                summary: "Rate-limit bypass on malformed bearer token",
                file: "packages/core/src/auth-guardrails.ts",
              },
            ],
          },
          usage: { inputTokens: 1240, outputTokens: 180, costUsd: 0.004 },
          createdAt: "2026-12-21T22:42:02.000Z",
          startedAt: "2026-12-21T22:42:02.000Z",
          finishedAt: "2026-12-21T22:43:40.000Z",
        },
        {
          id: "wfs_01j9wf_1",
          ordinal: 1,
          callHash: "wfhash1",
          workerName: "verifier",
          title: "Verify finding F-1",
          nodeId: "verify",
          prompt:
            "Independently verify finding F-1 from the auth guardrail review. Reproduce it with a failing test if possible.",
          changes: "none",
          childRunId: "run_01j9wf_child_002",
          status: "succeeded",
          result: "Confirmed F-1: a malformed bearer token skips the rate-limit check.",
          usage: { inputTokens: 1560, outputTokens: 240, costUsd: 0.005 },
          createdAt: "2026-12-21T22:42:02.000Z",
          startedAt: "2026-12-21T22:42:02.000Z",
          finishedAt: "2026-12-21T22:44:05.000Z",
        },
        {
          id: "wfs_01j9wf_2",
          ordinal: 2,
          callHash: "wfhash2",
          workerName: "implementer",
          title: "Apply guardrail fix",
          nodeId: "apply",
          prompt:
            "Apply the minimal fix for confirmed finding F-1 in packages/core/src/auth-guardrails.ts and add a regression test.",
          changes: "apply",
          childRunId: "run_01j9wf_child_003",
          status: "failed",
          error: "Apply conflict: packages/core/src/auth-guardrails.ts (1 conflict).",
          usage: { inputTokens: 1800, outputTokens: 300, costUsd: 0.003 },
          createdAt: "2026-12-21T22:44:12.000Z",
          startedAt: "2026-12-21T22:44:12.000Z",
          finishedAt: "2026-12-21T22:45:02.000Z",
        },
      ],
      result: {
        verdict: "approve_with_findings",
        confirmed: ["F-1"],
        applied: false,
        note: "Implementer apply conflicted; left for foreman review.",
      },
      createdAt: "2026-12-21T22:42:00.000Z",
      startedAt: "2026-12-21T22:42:00.000Z",
      finishedAt: "2026-12-21T22:45:04.000Z",
      updatedAt: "2026-12-21T22:45:04.000Z",
      usage: { inputTokens: 4600, outputTokens: 720, costUsd: 0.012 },
    },
  ],
};

const SAMPLE_PROJECT_TASKS: Record<string, TaskRecord[]> = {
  "ws-sample-storefront": [
    {
      id: "ptask_sample_1",
      factoryId: "ws-sample-storefront",
      taskKey: "DF-1",
      title: "Add idempotency keys & webhook retry ledger migration",
      description: "Ensure retried checkouts never charge twice and duplicate webhooks return 200.",
      status: "needs_you",
      priority: "urgent",
      tags: ["payments", "migration"],
      notes: "Waiting on schema_signoff gate for 0014_idempotency_ledger.sql.",
      linkedRunIds: ["run_01j9cloud_004", "task_01j9spec_checkout"],
      prRefs: [
        {
          url: "https://github.com/acme-eng/payments-api/pull/412",
          number: 412,
          repo: "acme-eng/payments-api",
          title: "Add 0014 idempotency ledger migration",
          status: "open",
          state: "draft",
        },
        {
          url: "https://github.com/acme-eng/payments-api/pull/417",
          number: 417,
          repo: "acme-eng/payments-api",
          title: "Webhook retry ledger runbook",
          status: "open",
        },
      ],
      version: 2,
      createdAt: "2026-12-22T21:30:00.000Z",
      updatedAt: "2026-12-22T21:42:00.000Z",
    },
    {
      id: "ptask_sample_2",
      factoryId: "ws-sample-storefront",
      taskKey: "DF-2",
      title: "Enforce EgressProxy domain allowlist telemetry",
      description: "Emit redacted egress_blocked audit events for HTTP and CONNECT tunnels.",
      status: "in_progress",
      priority: "high",
      tags: ["security", "sandbox"],
      notes: "Implement stage running unit tests; child sub-agent added 9 IPv6/CONNECT tests.",
      linkedRunIds: ["task_01j9run_egress"],
      prRefs: [],
      version: 3,
      createdAt: "2026-12-22T20:00:00.000Z",
      updatedAt: "2026-12-22T21:54:00.000Z",
    },
    {
      id: "ptask_sample_3",
      factoryId: "ws-sample-storefront",
      taskKey: "DF-3",
      title: "Bump storefront base image to Node 22",
      status: "in_review",
      priority: "medium",
      tags: ["infra"],
      notes: "PR #191 opened with passing Docker build.",
      linkedRunIds: ["run_01j9cloud_000"],
      prRefs: [
        {
          url: "https://github.com/acme-eng/storefront/pull/191",
          number: 191,
          repo: "acme-eng/storefront",
          status: "open",
        },
      ],
      version: 2,
      createdAt: "2026-12-21T22:40:00.000Z",
      updatedAt: "2026-12-21T22:47:30.000Z",
    },
    {
      id: "ptask_sample_4",
      factoryId: "ws-sample-storefront",
      taskKey: "DF-4",
      title: "Audit checkout error copy for currency mismatch edge cases",
      status: "queued",
      priority: "low",
      tags: ["ux", "checkout"],
      linkedRunIds: [],
      prRefs: [],
      version: 1,
      createdAt: "2026-12-23T08:40:00.000Z",
      updatedAt: "2026-12-23T08:40:00.000Z",
    },
  ],
};

const SAMPLE_PROJECT_DOCUMENTS: Record<string, LibraryDocumentRecord[]> = {
  "ws-sample-storefront": [
    {
      id: "pdoc_sample_mem",
      factoryId: "ws-sample-storefront",
      path: "MEMORY.md",
      contentType: "text/markdown; charset=utf-8",
      blobKey: "factories/ws-sample-storefront/blobs/sample-mem-v2",
      sizeBytes: 312,
      version: 2,
      etag: "sample-mem-v2",
      authorKind: "manager",
      createdAt: "2026-12-22T08:10:00.000Z",
      updatedAt: "2026-12-23T09:15:00.000Z",
    },
    {
      id: "pdoc_sample_pref",
      factoryId: "ws-sample-storefront",
      path: "preferences.md",
      contentType: "text/markdown; charset=utf-8",
      blobKey: "factories/ws-sample-storefront/blobs/sample-pref-v1",
      sizeBytes: 184,
      version: 1,
      etag: "sample-pref-v1",
      authorKind: "human",
      createdAt: "2026-12-22T08:05:00.000Z",
      updatedAt: "2026-12-22T08:05:00.000Z",
    },
    {
      id: "pdoc_sample_plan",
      factoryId: "ws-sample-storefront",
      path: "plans/checkout-idempotency.md",
      contentType: "text/markdown; charset=utf-8",
      blobKey: "factories/ws-sample-storefront/blobs/sample-plan-v1",
      sizeBytes: 428,
      version: 1,
      etag: "sample-plan-v1",
      authorKind: "manager",
      createdAt: "2026-12-22T21:32:00.000Z",
      updatedAt: "2026-12-22T21:32:00.000Z",
    },
    {
      id: "pdoc_sample_internal",
      factoryId: "ws-sample-storefront",
      path: "internal/egress-audit-run_01j9cloud_002.md",
      contentType: "text/markdown; charset=utf-8",
      blobKey: "factories/ws-sample-storefront/blobs/sample-internal-v1",
      sizeBytes: 290,
      version: 1,
      etag: "sample-internal-v1",
      authorKind: "worker",
      authorRunId: "run_01j9cloud_002",
      createdAt: "2026-12-22T21:19:00.000Z",
      updatedAt: "2026-12-22T21:19:00.000Z",
    },
  ],
};

const SAMPLE_PROJECT_DOCUMENT_TEXT: Record<string, Record<number, string>> = {
  pdoc_sample_mem: {
    1: "# Factory Memory\n\n- `storefront` and `payments-api` share the checkout webhook contract.\n",
    2: "# Factory Memory\n\n- `storefront` and `payments-api` share the checkout webhook contract.\n- Migration `0014_idempotency_ledger.sql` is awaiting `schema_signoff`.\n- EgressProxy telemetry now covers IPv6 loopback and CONNECT denials.\n",
  },
  pdoc_sample_pref: {
    1: "# Preferences\n\n- Keep pull requests small and focused.\n- Route schema migrations through the Blueprint for human signoff.\n",
  },
  pdoc_sample_plan: {
    1: "# Checkout Idempotency Plan\n\n1. Add `idempotency_keys` and `webhook_retry_ledger` tables using `CREATE INDEX CONCURRENTLY`.\n2. Replay cached 200 responses on duplicate `Idempotency-Key` headers.\n3. Purge ledger rows older than 30 days in batches.\n",
  },
  pdoc_sample_internal: {
    1: "# EgressProxy Audit Report\n\n- Verified 9 regression cases in `test/egress-telemetry.test.ts`.\n- Confirmed query strings and `Authorization` headers are stripped from audit payloads.\n",
  },
};

const SAMPLE_PROJECT_DOCUMENT_REVISIONS: Record<string, LibraryDocumentRevisionRecord[]> = {
  pdoc_sample_mem: [
    {
      id: "prev_sample_mem_2",
      documentId: "pdoc_sample_mem",
      version: 2,
      blobKey: "factories/ws-sample-storefront/blobs/sample-mem-v2",
      sizeBytes: 312,
      authorKind: "manager",
      summary: "Recorded migration 0014 gate and EgressProxy test status",
      createdAt: "2026-12-23T09:15:00.000Z",
    },
    {
      id: "prev_sample_mem_1",
      documentId: "pdoc_sample_mem",
      version: 1,
      blobKey: "factories/ws-sample-storefront/blobs/sample-mem-v1",
      sizeBytes: 102,
      authorKind: "human",
      summary: "Initial factory memory",
      createdAt: "2026-12-22T08:10:00.000Z",
    },
  ],
};

export function getSampleProjectTasks(factoryId: string): TaskRecord[] {
  return SAMPLE_PROJECT_TASKS[factoryId] ?? [];
}

export function getSampleTaskRuns(factoryId: string, taskIdOrKey: string): RunSummary[] {
  const task = (SAMPLE_PROJECT_TASKS[factoryId] ?? []).find(
    (item) => item.id === taskIdOrKey || item.taskKey === taskIdOrKey,
  );
  if (!task) return [];
  return task.linkedRunIds.map((id): RunSummary => {
    const blueprint = SAMPLE_TASKS.find((item) => item.task.id === id);
    if (blueprint) {
      const firstLine = blueprint.task.prompt.trim().split(/\r?\n/)[0] ?? blueprint.task.prompt;
      return {
        kind: "blueprint",
        id,
        status: blueprint.task.status,
        title: firstLine,
        prompt: blueprint.task.prompt,
        factoryId,
        taskId: task.id,
        createdAt: blueprint.task.createdAt,
        updatedAt: blueprint.task.updatedAt,
      };
    }
    const run = SAMPLE_CLOUD_RUNS.find((item) => item.id === id);
    if (run) {
      return {
        kind: "agent",
        id,
        status: run.status,
        title: run.title,
        prompt: run.title,
        factoryId,
        taskId: task.id,
        workerName: run.workerName,
        ...(run.gitOutcome?.prUrl
          ? {
              prUrl: run.gitOutcome.prUrl,
              prRefs: [
                {
                  url: run.gitOutcome.prUrl,
                  ...(run.gitOutcome.prNumber ? { number: run.gitOutcome.prNumber } : {}),
                },
              ],
            }
          : {}),
        createdAt: run.createdAt,
        updatedAt: run.updatedAt,
      };
    }
    return { kind: "agent", id, status: "unknown", factoryId, taskId: task.id };
  });
}

export function getSampleProjectDocuments(factoryId: string): LibraryDocumentRecord[] {
  return SAMPLE_PROJECT_DOCUMENTS[factoryId] ?? [];
}

export function getSampleProjectDocumentContent(
  factoryId: string,
  target: { id?: string; path?: string; version?: number },
): LibraryDocumentContentResponse | null {
  const docs = SAMPLE_PROJECT_DOCUMENTS[factoryId] ?? [];
  const doc = docs.find((d) =>
    target.id ? d.id === target.id : target.path ? d.path === target.path : false,
  );
  if (!doc) return null;
  const version = target.version ?? doc.version;
  const text = SAMPLE_PROJECT_DOCUMENT_TEXT[doc.id]?.[version] ?? "";
  return {
    document: doc,
    content: text,
    encoding: "utf-8",
  };
}

export function getSampleProjectDocumentRevisions(
  factoryId: string,
  documentId: string,
): LibraryDocumentRevisionRecord[] {
  const docs = SAMPLE_PROJECT_DOCUMENTS[factoryId] ?? [];
  const doc = docs.find((d) => d.id === documentId);
  if (!doc) return [];
  return (
    SAMPLE_PROJECT_DOCUMENT_REVISIONS[documentId] ?? [
      {
        id: `prev_${documentId}_1`,
        documentId,
        version: doc.version,
        blobKey: doc.blobKey,
        sizeBytes: doc.sizeBytes,
        authorKind: doc.authorKind,
        authorRunId: doc.authorRunId,
        summary: "Initial version",
        createdAt: doc.updatedAt,
      },
    ]
  );
}

export const SAMPLE_AUDIT_EVENTS: AuditEvent[] = [
  {
    id: "aud_sample_1",
    timestamp: "2026-12-23T09:15:04.000Z",
    actorUserId: "usr_sample_ada",
    actorName: "Ada Lovelace",
    actorEmail: "ada@example.com",
    actorRole: "owner",
    action: "notification.subscription_created",
    targetType: "notification_subscription",
    targetId: "nsub_sample_t3",
    factoryId: "ws-sample-storefront",
    organizationId: "org-sample-acme",
    teamId: "team-sample-platform",
    metadata: {
      kind: "t3code",
      name: "Coordinator wake",
      format: "t3code",
      events: ["run_updated", "gate_opened", "question_opened", "task_updated"],
      enabled: true,
      hasSecret: true,
    },
  },
  {
    id: "aud_sample_2",
    timestamp: "2026-12-23T09:12:20.000Z",
    actorUserId: "usr_sample_ada",
    actorName: "Ada Lovelace",
    actorEmail: "ada@example.com",
    actorRole: "owner",
    action: "gate.answered",
    targetType: "gate",
    targetId: "gate-9",
    factoryId: "ws-sample-storefront",
    organizationId: "org-sample-acme",
    teamId: "team-sample-platform",
    metadata: {
      blueprintRunId: "task-sample-1",
      runId: "run_01j9cloud_002",
      stageName: "review",
      gateName: "Approve release",
      answer: "approved",
      hasNote: true,
    },
  },
  {
    id: "aud_sample_3",
    timestamp: "2026-12-23T08:45:18.000Z",
    actorUserId: "usr_sample_omar",
    actorName: "Omar Faruq",
    actorEmail: "omar@example.com",
    actorRole: "admin",
    action: "factory.member_role_changed",
    targetType: "factory_member",
    targetId: "usr_sample_sam",
    factoryId: "ws-sample-storefront",
    organizationId: "org-sample-acme",
    teamId: "team-sample-platform",
    metadata: {
      userId: "usr_sample_sam",
      fromRole: "viewer",
      toRole: "manager",
      ownershipChanged: false,
    },
  },
  {
    id: "aud_sample_4",
    timestamp: "2026-12-23T08:30:02.000Z",
    actorUserId: "usr_sample_ada",
    actorName: "Ada Lovelace",
    actorEmail: "ada@example.com",
    actorRole: "admin",
    action: "invitation.created",
    targetType: "invitation",
    targetId: "sinv_sample_platform",
    factoryId: "ws-sample-storefront",
    organizationId: "org-sample-acme",
    teamId: "team-sample-platform",
    metadata: {
      scope: "factory",
      targetId: "ws-sample-storefront",
      role: "manager",
      email: "[REDACTED]",
      expiresAt: "2027-01-01T08:30:02.000Z",
    },
  },
  {
    id: "aud_sample_5",
    timestamp: "2026-12-22T17:05:44.000Z",
    actorUserId: "usr_sample_ada",
    actorName: "Ada Lovelace",
    actorEmail: "ada@example.com",
    actorRole: "admin",
    action: "user.role_changed",
    targetType: "user",
    targetId: "usr_sample_omar",
    metadata: { email: "omar@example.com", fromRole: "member", toRole: "admin" },
  },
  {
    id: "aud_sample_6",
    timestamp: "2026-12-22T16:40:11.000Z",
    actorUserId: "usr_sample_ada",
    actorName: "Ada Lovelace",
    actorEmail: "ada@example.com",
    actorRole: "admin",
    action: "organization.factory_definition_updated",
    targetType: "organization",
    targetId: "org-sample-acme",
    organizationId: "org-sample-acme",
    metadata: {
      definitionSaved: true,
      factoryName: "acme-engineering",
      snapshotId: "snap-sample-org",
      allowTeamDefinitionOverride: true,
    },
  },
  {
    id: "aud_sample_7",
    timestamp: "2026-12-22T16:12:09.000Z",
    actorUserId: "usr_sample_ada",
    actorName: "Ada Lovelace",
    actorEmail: "ada@example.com",
    actorRole: "admin",
    action: "provider.credential_set",
    targetType: "provider",
    targetId: "anthropic",
    metadata: { masked: "••••7Qk2" },
  },
];

export function getSampleFactorySchedules(_factoryId: string): import("@/types/api").FactoryScheduleRecord[] {
  return [];
}

export const SAMPLE_BUDGETS: BudgetSettingsResponse = {
  version: 3,
  updatedAt: "2026-12-22T09:15:00.000Z",
  updatedBy: "ada",
  sections: {
    agentRun: [
      {
        key: "maxRunTokens",
        label: "Max tokens per run",
        scope: "Each Agent Run",
        unit: "tokens",
        deployment: null,
        saved: 2_000_000,
        defaultValue: null,
        effective: 2_000_000,
        source: "saved",
        locked: false,
      },
      {
        key: "maxRunCostUsd",
        label: "Max cost per run (USD)",
        scope: "Each Agent Run",
        unit: "usd",
        deployment: null,
        saved: null,
        defaultValue: null,
        effective: null,
        source: "unset",
        locked: false,
      },
    ],
    blueprintRun: [
      {
        key: "maxTaskTokens",
        label: "Max tokens per Blueprint Run",
        scope: "Whole Blueprint Run, including stages, child runs and previous attempts",
        unit: "tokens",
        deployment: 10_000_000,
        saved: null,
        defaultValue: null,
        effective: 10_000_000,
        source: "deployment",
        locked: true,
      },
      {
        key: "maxTaskCostUsd",
        label: "Max cost per Blueprint Run (USD)",
        scope: "Whole Blueprint Run, including stages, child runs and previous attempts",
        unit: "usd",
        deployment: null,
        saved: 20,
        defaultValue: null,
        effective: 20,
        source: "saved",
        locked: false,
      },
    ],
    repos: [
      {
        key: "maxTaskTokens",
        label: "Max tokens per repo factory task",
        scope: "Each task of a repo's own factory",
        unit: "tokens",
        deployment: null,
        saved: null,
        defaultValue: 10_000_000,
        effective: 10_000_000,
        source: "default",
        locked: false,
      },
      {
        key: "maxTaskCostUsd",
        label: "Max cost per repo factory task (USD)",
        scope: "Each task of a repo's own factory",
        unit: "usd",
        deployment: null,
        saved: null,
        defaultValue: 20,
        effective: 20,
        source: "default",
        locked: false,
      },
      {
        key: "maxDayCostUsd",
        label: "Max daily cost per repo factory (USD)",
        scope: "Each repo's own factory, from midnight to midnight UTC",
        unit: "usd",
        deployment: null,
        saved: null,
        defaultValue: 50,
        effective: 50,
        source: "default",
        locked: false,
      },
    ],
  },
};
