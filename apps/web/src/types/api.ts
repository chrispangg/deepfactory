export interface BlueprintGraphNode {
  id: string;
  label: string;
  displayName?: string;
  /** `merge` is where the work of stages that ran at the same time comes together. */
  kind: "start" | "end" | "leaf" | "scope" | "merge";
  /** Only for `merge`: the stages whose work it combines. */
  merges?: string[];
  worker?: string;
  scopePath: string[];
  gates: Array<{ name: string; prompt: string; outputs: string; when?: string }>;
  prompt?: string;
  promptFile?: string;
  inputs?: string;
  outputs?: string;
}

export interface BlueprintGraphEdge {
  id: string;
  source: string;
  target: string;
  when?: string;
  conditional: boolean;
}

export interface BlueprintGraphPayload {
  rootWorker?: string;
  nodes: BlueprintGraphNode[];
  edges: BlueprintGraphEdge[];
}

export interface WorkerSummary {
  name: string;
  role: string;
  runner?: string;
  secrets: string[];
  mcpServers: Record<string, unknown>;
  skills: Array<{ name: string; scope: string }>;
  execution:
    | { kind: "model"; model: string }
    | {
        kind: "harness";
        harness: { type: string; model: string; reasoningLevel?: string };
      };
}

export interface FactoryInfo {
  name: string;
  schemaVersion: string;
  description?: string;
  foreman: string;
  repositories: Array<{ codeForge: string; owner: string; name: string; deferred?: boolean }>;
  runners: Record<string, { name: string; os: string; arch?: string; runnerHash: string }>;
  workers: Record<string, WorkerSummary>;
  scorers: Record<
    string,
    { name: string; slug: string; passingScore: number; samplingRate: number; model?: string }
  >;
}

export interface ControlPlaneRuntimeInfo {
  state: string;
  artifacts: string;
  secrets: string;
  sandbox: string;
  harnesses: string[];
  defaultHarnessOverride?: string;
  /** Whether a run uses the factory in its repo, if that has one. */
  repoFactories?: boolean;
  repoFactoriesOffReason?: string;
}

export interface HealthResponse {
  ok: boolean;
  factoryName: string;
  schemaVersion: string;
  authEnabled?: boolean;
  counts: {
    workers: number;
    runners: number;
    stages: number;
    scorers: number;
  };
  runtime?: ControlPlaneRuntimeInfo;
  /** Present only when the server has a provider credential store wired. Never includes a secret. */
  providers?: {
    configured: number;
    defaults: ProviderDefaults | null;
  };
}

export interface StaticPreviewHealthResponse {
  ok: false;
  mode: "static-preview";
}

export type HealthProbeResponse = HealthResponse | StaticPreviewHealthResponse;

export interface FactoryResponse {
  factory: FactoryInfo;
  blueprintGraph: BlueprintGraphPayload;
}

export interface FactoryEditPrSummary {
  number: number;
  url: string;
  state: "open" | "draft" | "merged" | "closed";
  branch: string;
  baseBranch: string;
  baseCommit: string;
  changedFiles: string[];
  author?: string;
  createdAt: string;
}

export interface RunFactoryEditMeta {
  canEdit: boolean;
  reason?: string;
  editRevision?: string;
  openPrs?: FactoryEditPrSummary[];
}

export interface FactoryEditValidationResponse {
  ok: boolean;
  problems: string[];
  notices: string[];
}

export interface FactoryEditConflictFile {
  path: string;
  reason: "content_conflict" | "deleted_on_main" | "added_on_main";
  baseContent: string | null;
  currentContent: string | null;
  yoursContent: string;
}

export interface FactoryEditPrRequest {
  baseCommit?: string;
  baseFiles?: FactoryEditableFile[];
  edits: Record<string, string>;
  title?: string;
  body?: string;
  expectedEditRevision?: string;
  allowConcurrentPr?: boolean;
}

export type FactoryEditPrResponse =
  | {
      ok: true;
      pr: {
        number: number;
        url: string;
        state: "open" | "draft" | "merged" | "closed";
      };
      branch: string;
      baseBranch: string;
      baseCommit: string;
      pinnedCommit: string;
      rebasedFrom?: string;
      mergedFiles?: string[];
      changedFiles: string[];
      notices: string[];
      editRevision: string;
    }
  | {
      ok: false;
      code:
        | "validation_failed"
        | "no_changes"
        | "invalid_path"
        | "not_repo_factory"
        | "permission_denied"
        | "pr_permission_denied"
        | "concurrent_edit"
        | "merge_conflict"
        | "merge_validation_failed"
        | "remote_error";
      error: string;
      problems?: string[];
      branch?: string;
      latestCommit?: string;
      editRevision?: string;
      existingPr?: FactoryEditPrSummary;
      conflictingFiles?: FactoryEditConflictFile[];
      latestFiles?: FactoryEditableFile[];
    };

export interface RunFactoryResponse {
  snapshotId: string;
  sourceKind: "repo" | "server";
  definitionSource?: FactorySource;
  resolution?: FactoryResolutionInfo;
  gitSha?: string;
  factory: FactoryInfo;
  blueprintGraph: BlueprintGraphPayload;
  files: FactoryEditableFile[];
  filesAvailable: boolean;
  edit?: RunFactoryEditMeta;
}

export interface ScopeFrame {
  scopePath: string[];
  currentStage: string;
  scopeWorker: string;
  /** The task session that owns this scope's conversation. */
  sessionId?: string;
  /** The last attempt at `currentStage` that someone retried. */
  retriedRunId?: string;
  /** Set while `currentStage` and others next to it run at the same time. */
  parallel?: {
    /** In the order they're merged. `scopeStack` is empty once a branch has finished. */
    branches: Array<{ stage: string; scopeStack: ScopeFrame[]; lastRunId: string | null }>;
    mergeRunId?: string;
  };
}

/** Limits on a whole task. 0 means no limit. */
export interface TaskBudget {
  maxTaskTokens?: number;
  maxTaskCostUsd?: number;
}

/** The repo that brought its own factory, and where in it that was read. */
export interface FactorySource {
  codeForge: string;
  owner: string;
  name: string;
  branch: string;
  commit: string;
}

export type RepoIdentity = Pick<FactorySource, "codeForge" | "owner" | "name">;

export type RepoFactoryCheck =
  /** Every run uses the server's factory. */
  | { kind: "off"; reason: string }
  | { kind: "unknown-repo" }
  | { kind: "unreadable"; repo: RepoIdentity; problems: string[] }
  /** Without a `branch`, the repo is empty. */
  | { kind: "no-branch"; repo: RepoIdentity; branch?: string }
  | { kind: "none"; repo: RepoIdentity; branch: string; commit: string }
  | { kind: "invalid"; repo: RepoIdentity; branch: string; commit: string; problems: string[] }
  | {
      kind: "ok";
      repo: RepoIdentity;
      branch: string;
      commit: string;
      factory: FactoryInfo;
      blueprintGraph: BlueprintGraphPayload;
      notices: string[];
    };

export type FactoryResolutionSource = "repo" | "factory" | "team" | "organization" | "instance";

export interface FactoryResolutionInfo {
  source: FactoryResolutionSource;
  reason: string;
  factoryName: string;
  factorySnapshotId?: string;
  organizationId?: string;
  teamId?: string;
  factoryId?: string;
  definitionMode?: FactoryDefinitionMode;
  definitionName?: string;
  teamOverrideIgnored?: boolean;
  repository?: {
    codeForge?: string;
    owner?: string;
    name?: string;
    branch?: string;
    commit?: string;
  };
}

export interface FactoryConfigInfo {
  factoryName: string;
  files: Record<string, string>;
  snapshotId: string;
  updatedAt: string;
  updatedByUserId?: string;
}

export interface FactorySummaryInfo {
  name: string;
  description?: string;
  schemaVersion: string;
  workers: string[];
  stages: string[];
  scorers: string[];
}

export interface BlueprintRunRecord {
  id: string;
  kind?: "blueprint";
  factoryId?: string;
  snapshotId: string;
  /** Missing when it uses the server's own factory. */
  definitionSource?: FactorySource;
  factoryResolution?: FactoryResolutionInfo;
  triggerSource: string;
  prompt: string;
  status: "queued" | "running" | "waiting_on_gate" | "completed" | "failed" | "cancelled";
  scopeStack: ScopeFrame[];
  /** This task's own limit, subject to deployment and repo ceilings. */
  budget?: TaskBudget;
  /** When someone last asked for it to be tried again. */
  retriedAt?: string;
  /** Why the task failed, when none of its runs can say. */
  errorMessage?: string;
  triggerPayload?: Record<string, unknown>;
  prUrl?: string;
  prRefs?: TaskPrRef[];
  createdAt: string;
  updatedAt: string;
}

export interface RunRepoSpec {
  codeForge?: "github" | "gitlab" | "azure-devops" | "origin" | "bitbucket";
  owner?: string;
  name?: string;
  cloneUrl?: string;
  baseBranch?: string;
  workingBranch?: string;
  autoCreatePr?: boolean;
  prDraft?: boolean;
}

export interface RunGitOutcome {
  baseSha?: string;
  headSha?: string;
  branchName?: string;
  filesChanged: number;
  insertions: number;
  deletions: number;
  /** A Blueprint task started pushing this run's work. Alone, it doesn't say how that ended. */
  pushStarted?: boolean;
  pushed?: boolean;
  prUrl?: string;
  prNumber?: number;
}

export type RunStatus =
  | "queued"
  | "running"
  | "paused_on_gate"
  | "succeeded"
  | "failed"
  | "cancelling"
  | "cancelled";

export type RunKind = "agent" | "blueprint";

/** The agent of one run, as the server recorded it when the run started. */
export interface RunAgent {
  harnessType: string;
  /** The model asked for. Missing when the agent was left to use its own default. */
  model?: string;
  /** The model the agent said it used. Not every agent says. */
  reportedModel?: string;
  /** `hasNoAgent` is set when the server did the work itself, as when it merges stages. */
  inputs?: Record<string, unknown>;
}

export interface RunRecord extends RunAgent {
  id: string;
  kind?: RunKind;
  /** Board Task linked to this Run, when any. */
  taskId?: string;
  blueprintRunId?: string;
  factoryId?: string;
  parentRunId?: string;
  /** The task session (worker conversation) this run belongs to. */
  sessionId?: string;
  scopePath: string[];
  stageName?: string;
  title?: string;
  triggerSource?: string;
  externalRef?: string;
  definitionName?: string;
  /** Missing when it uses the server's own factory. */
  definitionSource?: FactorySource;
  factoryResolution?: FactoryResolutionInfo;
  workerName: string;
  harnessSessionId?: string;
  reasoningLevel?: string;
  runnerName?: string;
  sandboxTarget?: string;
  repoSpec?: RunRepoSpec;
  workspaceSnapshotKey?: string;
  gitOutcome?: RunGitOutcome;
  status: RunStatus;
  outputs?: Record<string, unknown>;
  usage?: {
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens?: number;
    costUsd?: number;
  };
  leaseOwner?: string;
  leaseExpiresAt?: string;
  cancelRequestedAt?: string;
  errorCode?: string;
  errorMessage?: string;
  createdAt?: string;
  startedAt: string;
  finishedAt?: string;
  updatedAt?: string;
}

/** A subagent that ran inside its parent run's sandbox and shared its working tree. */
export interface InlineSubagentRecord {
  id: string;
  parentRunId: string;
  mode: "inline";
  title?: string;
  prompt: string;
  workerName: string;
  harnessType: string;
  model?: string;
  reasoningLevel?: string;
  status: "running" | "succeeded" | "failed" | "cancelled";
  startedAt: string;
  finishedAt?: string;
  durationMs?: number;
  harnessSessionId?: string;
  summary?: string;
  errorCode?: string;
  errorMessage?: string;
  usage?: {
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens?: number;
    costUsd?: number;
  };
}

export interface RunMessageRecord {
  id: string;
  runId: string;
  seq: number;
  role: "user" | "system";
  author?: string;
  content: string;
  status: "queued" | "running" | "completed" | "failed" | "cancelled";
  snapshotKey?: string;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
}

export interface RunMailboxMessage {
  id: string;
  fromRunId: string;
  toRunId: string;
  kind: "message" | "result" | "question" | "status";
  body: string;
  readAt?: string;
  createdAt: string;
}

export interface UserQuestionOption {
  label: string;
  description?: string;
  recommended?: boolean;
}

export interface UserQuestionItem {
  header?: string;
  question: string;
  multiSelect?: boolean;
  options: UserQuestionOption[];
}

export interface UserQuestionAnswer {
  header?: string;
  question: string;
  selected: string[];
  other?: string;
  text: string;
}

export interface UserQuestionRecord {
  id: string;
  runId?: string;
  blueprintRunId?: string;
  factoryId?: string;
  questions: UserQuestionItem[];
  status: "open" | "answered";
  answers?: UserQuestionAnswer[];
  answeredBy?: string;
  createdAt: string;
  answeredAt?: string;
}

export type DynamicWorkerRole = "implement" | "review" | "verify" | "research";

export type WorkflowJobStatus = "queued" | "running" | "completed" | "failed" | "cancelled";

export type WorkflowStepStatus = "pending" | "running" | "succeeded" | "failed" | "cancelled";

/** Display-only declarative graph metadata attached to a workflow plan. */
export type WorkflowPlanGraphNodeKind = "agent" | "verify" | "synthesize" | "loop" | "revise";
export type WorkflowPlanGraphEdgeKind = "next" | "loop" | "revise" | "branch";

export interface WorkflowPlanGraphPhase {
  id: string;
  title: string;
}

export interface WorkflowPlanGraphNode {
  id: string;
  worker: string;
  title: string;
  phase?: string;
  kind?: WorkflowPlanGraphNodeKind;
  notes?: string;
}

export interface WorkflowPlanGraphEdge {
  id: string;
  from: string;
  to: string;
  kind?: WorkflowPlanGraphEdgeKind;
  label?: string;
}

export interface WorkflowPlanGraph {
  phases?: WorkflowPlanGraphPhase[];
  nodes: WorkflowPlanGraphNode[];
  edges?: WorkflowPlanGraphEdge[];
}

/** A run-scoped dynamic worker spec pinned on a workflow job. */
export interface WorkflowWorkerSpec {
  name: string;
  description?: string;
  systemPrompt: string;
  role?: DynamicWorkerRole;
  harness?: string;
  model?: string;
  reasoningLevel?: string;
  skills?: string[];
  applyChanges?: boolean;
}

export interface WorkflowUsage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  costUsd?: number;
}

/** One `agent()` call in a workflow strategy script. */
export interface WorkflowStepRecord {
  id: string;
  ordinal: number;
  callHash?: string;
  workerName: string;
  title?: string;
  nodeId?: string;
  prompt: string;
  schema?: Record<string, unknown>;
  changes: "apply" | "none";
  childRunId?: string;
  status: WorkflowStepStatus;
  result?: unknown;
  error?: string;
  usage?: WorkflowUsage;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
}

/** One `run_workflow` job on a root foreman Agent Run. */
export interface WorkflowJobRecord {
  id: string;
  planRevision: number;
  status: WorkflowJobStatus;
  script?: string;
  args?: unknown;
  limits?: Record<string, unknown>;
  graph?: WorkflowPlanGraph;
  workers: WorkflowWorkerSpec[];
  steps: WorkflowStepRecord[];
  result?: unknown;
  error?: string;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  updatedAt?: string;
  usage?: WorkflowUsage;
}

export interface RunDetailResponse {
  kind?: RunKind;
  run: RunRecord;
  messages: RunMessageRecord[];
  eventsCount: number;
  scores?: ScoreRecord[];
  missingScores?: MissingScoreRecord[];
  children?: RunRecord[];
  /** In-sandbox subagents that ran inside this run's sandbox/workspace. */
  subagents?: InlineSubagentRecord[];
  mailbox?: RunMailboxMessage[];
  questions?: UserQuestionRecord[];
  /** Dynamic workflow jobs planned by a root foreman run; `[]` when it has none. */
  workflowJobs?: WorkflowJobRecord[];
}

export interface BenchmarkSuiteSummary {
  slug: string;
  name: string;
  description?: string;
  configurations: Array<{ name: string }>;
  tasks: Array<{ slug: string; title: string; prompt: string; successCriteria: string }>;
}

export interface BenchmarkRunRecord {
  id: string;
  suiteSlug: string;
  suiteName: string;
  factoryName: string;
  status: "running" | "completed" | "failed";
  createdAt: string;
  finishedAt?: string;
}

export interface BenchmarkTrialRecord {
  id: string;
  benchmarkRunId: string;
  suiteSlug: string;
  configName: string;
  taskSlug: string;
  runId?: string;
  status: "succeeded" | "failed";
  /** Null, like `passed`, if the model gave no answer. `rationale` says why. */
  score: number | null;
  passed: boolean | null;
  rationale: string;
  durationMs: number;
  usage?: { inputTokens: number; outputTokens: number };
  createdAt: string;
}

export interface BenchmarkConfigSummary {
  configName: string;
  total: number;
  passed: number;
  failed: number;
  /** Trials the model gave no grade. `passRate` and `avgScore` leave them out. */
  unscored?: number;
  passRate: number | null;
  avgScore: number | null;
  avgDurationMs: number;
  totalInputTokens: number;
  totalOutputTokens: number;
}

export interface BenchmarkRunWithMatrix {
  benchmarkRun: BenchmarkRunRecord;
  trials: BenchmarkTrialRecord[];
  summaryByConfig: BenchmarkConfigSummary[];
}

export interface BenchmarksResponse {
  suites: BenchmarkSuiteSummary[];
  runs: BenchmarkRunWithMatrix[];
}

export interface RunDiffResponse {
  runId: string;
  snapshotKey: string | null;
  capturedAt?: string;
  branchName?: string;
  baseSha?: string;
  headSha?: string;
  stats: { filesChanged: number; insertions: number; deletions: number };
  unifiedDiff: string;
  untrackedFiles: string[];
}

export interface GateRecord {
  id: string;
  blueprintRunId: string;
  runId: string;
  stageName: string;
  gateName: string;
  /** "question" for an ad-hoc question the Factory Foreman asked. */
  kind?: "gate" | "question";
  prompt: string;
  expectedOutputs: string;
  status: "open" | "answered" | "expired";
  checkpointKey?: string;
  responseAnswer?: string;
  responseNote?: string;
  answeredBy?: string;
  createdAt: string;
  answeredAt?: string;
}

export interface EventRecord {
  seq: number;
  blueprintRunId?: string;
  runId?: string;
  stageName?: string;
  event: Record<string, unknown> & { kind: string };
  ts: string;
}

export interface ScoreRecord {
  id: string;
  blueprintRunId?: string;
  runId?: string;
  stageName?: string;
  scorerName: string;
  label: string;
  score: number;
  passed: boolean;
  rationale: string;
  modelUsed?: string;
  createdAt: string;
}

/** A scorer whose model gave no answer that can be used. */
export interface MissingScoreRecord {
  blueprintRunId?: string;
  runId?: string;
  stageName?: string;
  scorerName: string;
  model?: string;
  reason: string;
  createdAt: string;
}

/** One run of a Blueprint stage. */
/** Where a task stands on one stage. `runId` to `leaseExpiresAt` describe the stage's latest run. */
export interface StageRun {
  name: string;
  scopePath: string[];
  runId: string;
  status: RunStatus;
  startedAt: string;
  leaseExpiresAt?: string;
  /** How often work reached the stage. Trying again after a failure isn't another visit. */
  visits: number;
  /** The later stage that returned the work, when that started the latest run. */
  sentBackBy?: string;
}

export interface BlueprintRunListItem {
  task: BlueprintRunRecord;
  prUrl?: string;
  prRefs?: TaskPrRef[];
  runsCount: number;
  activeStage?: string;
  /** One entry per stage the task has run, in the order it first reached them. */
  stages?: StageRun[];
  /** Each agent and model that worked on it, in the order they started. */
  agents?: RunAgent[];
  /** The approval that has been open the longest. */
  openGate?: GateRecord;
  /** Every open approval, oldest first. */
  openGates?: GateRecord[];
  scores: ScoreRecord[];
  missingScores?: MissingScoreRecord[];
}

export interface BlueprintRunSessionSummary {
  id: string;
  workerName: string;
  isRoot?: boolean;
  parentSessionId?: string;
  scopePath: string[];
  primaryRunId?: string;
  latestRunId?: string;
  stageNames: string[];
  status: "running" | "waiting_on_gate" | "idle";
  harnessType?: string;
  model?: string;
  tokens: number;
  costUsd: number;
  startedAt: string;
  updatedAt: string;
}

export interface BlueprintRunDetailResponse {
  kind?: "blueprint";
  task: BlueprintRunRecord;
  runs: RunRecord[];
  stages?: StageRun[];
  /** Each worker conversation of the task, the Factory Foreman's root session first. */
  sessions?: BlueprintRunSessionSummary[];
  foremanRunId?: string;
  gates: GateRecord[];
  /** AskUserQuestion records asked by the task's agents. */
  questions?: UserQuestionRecord[];
  events: EventRecord[];
  scores: ScoreRecord[];
  missingScores?: MissingScoreRecord[];
  /** What all its runs used, with their child runs. Missing for sample data. */
  usage?: { tokens: number; costUsd: number };
  limit?: TaskBudget;
  /** Set when the limit keeps another stage from starting. */
  reachedLimit?: string;
  /** A larger retry request cannot lift the active ceiling. */
  hardLimitReached?: boolean;
  /** The Blueprint it follows. Missing when that's the server's. */
  blueprintGraph?: BlueprintGraphPayload;
  prUrl?: string;
  prRefs?: TaskPrRef[];
}

export interface EnrichedGate {
  gate: GateRecord;
  taskPrompt: string;
  taskStatus: string;
  stageOutput?: string;
}

export interface ScoresResponse {
  scores: Array<{ score: ScoreRecord; taskPrompt: string }>;
  missingScores?: Array<{ missing: MissingScoreRecord; taskPrompt: string }>;
  summary: {
    total: number;
    passed: number;
    failed: number;
    passRate: number | null;
    avgScore: number | null;
  };
}

// Tier 3 Platform APIs
export interface SpendTotals {
  totalRuns: number;
  succeeded: number;
  failed: number;
  cancelled: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  totalCostUsd: number;
}

export interface SpendByWorker {
  workerName: string;
  runs: number;
  succeeded: number;
  failed: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

export interface SpendByModel {
  model: string;
  harnessType: string;
  runs: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

export interface SpendByDay {
  date: string;
  runs: number;
  tokens: number;
  costUsd: number;
}

export interface SpendAnalyticsResponse {
  totals: SpendTotals;
  byWorker: SpendByWorker[];
  byModel: SpendByModel[];
  byDay: SpendByDay[];
}

export interface RunSnapshotFileEntry {
  path: string;
  kind: "untracked" | "modified";
  sizeBytes: number;
  preview?: string;
  truncated?: boolean;
  isBinary?: boolean;
}

export interface RunFilesResponse {
  runId: string;
  snapshotKey: string | null;
  capturedAt?: string;
  files: RunSnapshotFileEntry[];
}

export type FactoryFileCategory =
  | "manifest"
  | "worker"
  | "stage"
  | "scorer"
  | "runner"
  | "automation"
  | "webhook"
  | "skill"
  | "benchmark";

export interface FactoryEditableFile {
  path: string;
  category: FactoryFileCategory;
  language: "yaml" | "markdown";
  sizeBytes: number;
  content: string;
}

export interface FactoryFilesResponse {
  factoryName: string;
  rootDir: string;
  files: FactoryEditableFile[];
}

export interface SpecDiagnostic {
  severity: "error" | "warning";
  code: string;
  message: string;
  file: string;
  line?: number;
  column?: number;
  instancePath?: string;
}

export interface FactoryFileSaveResponse {
  ok: boolean;
  saved: boolean;
  path: string;
  diagnostics: SpecDiagnostic[];
}

export interface ConfiguredWebhookSummary {
  name: string;
  authMode: string;
  signatureScheme?: string;
  secretName: string;
  deliveryIdHeader?: string;
  enabled: boolean;
  endpointPath: string;
}

export interface WebhookDeliveryRecord {
  webhookName: string;
  deliveryId: string;
  receivedAt: string;
}

export interface WebhookDeliveriesResponse {
  webhooks: ConfiguredWebhookSummary[];
  deliveries: WebhookDeliveryRecord[];
  totalDeliveries: number;
}

export interface RepoSecretsEntry {
  repo: RepoIdentity;
  secrets: string[];
}

export interface RepoSecretsListResponse {
  repos: RepoSecretsEntry[];
  forges: string[];
  repoFactoriesEnabled: boolean;
  repoFactoriesOffReason?: string;
}

export interface RepoSecretMutationResponse {
  ok: true;
  repo: RepoIdentity;
  secrets: string[];
}

// Provider credentials (/api/v1/providers, admin-only, secrets are write-only)
export type ProviderId = "anthropic" | "openai" | "google" | "openrouter" | "deepseek" | "github" | "npm" | "computesdk";

/** Where a provider's key comes from: the encrypted store, the environment, or nowhere. */
export type ProviderSource = "stored" | "env" | "none";

export type ProviderKind = "model-provider" | "service" | "sandbox";

export type ProviderCredentialStatus = "untested" | "ok" | "error";

export interface ProviderRow {
  id: ProviderId;
  label: string;
  kind: ProviderKind;
  envVar: string;
  source: ProviderSource;
  /** Last 4 characters only (`••••9f3c`); null unless `source === "stored"`. */
  masked: string | null;
  status: ProviderCredentialStatus | null;
  lastTestedAt: string | null;
  lastError: string | null;
  addedBy: string | null;
  addedAt: string | null;
  defaultModel: string | null;
  isDefault: boolean;
  /** Harness ids this provider's key unlocks (server-derived). */
  unlocks: string[];
  testable: boolean;
  hasModelCatalogue: boolean;
}

export interface ProviderDefaults {
  harness: string;
  provider: ProviderId | null;
  model: string | null;
  /** The model string a harness receives, e.g. `deepseek/deepseek-flash`. Null for the practice agent. */
  modelString: string | null;
}

export interface HarnessOption {
  id: string;
  name: string;
  providers: ProviderId[];
  available: boolean;
}

export interface ProvidersListResponse {
  providers: ProviderRow[];
  defaults: ProviderDefaults | null;
  harnesses: HarnessOption[];
}

export interface ProviderMutationResponse {
  provider: ProviderRow;
}

export interface ProviderRemoveResponse {
  ok: true;
  provider: ProviderRow;
}

export interface ProviderTestResponse {
  ok: boolean;
  persisted: boolean;
  checkedAt: string;
  provider: ProviderRow;
  error?: string | null;
}

export interface ProviderModelOption {
  id: string;
  name?: string;
}

export interface ProviderModelsResponse {
  provider: ProviderId;
  source: "live" | "builtin";
  fetchedAt: string;
  models: ProviderModelOption[];
  /** Why the built-in list was used; absent when `source === "live"`. */
  fallbackReason?: string;
}

export interface ProviderDefaultsResponse {
  defaults: ProviderDefaults | null;
}

/** Body of `PUT /api/v1/providers/defaults`: a harness+provider+model, the practice agent, or null to clear. */
export type ProviderDefaultsRequest =
  | { harness: "mock" }
  | { harness: null }
  | { harness: string; provider: ProviderId; model: string };

// Budget settings (/api/v1/settings/budgets, admin-only)
export type BudgetUnit = "tokens" | "usd";

export type BudgetSource = "deployment" | "saved" | "default" | "unset";

export interface BudgetField {
  key: string;
  label: string;
  scope: string;
  unit: BudgetUnit;
  deployment: number | null;
  saved: number | null;
  defaultValue: number | null;
  effective: number | null;
  source: BudgetSource;
  locked: boolean;
}

export interface BudgetSettingsResponse {
  version: number;
  updatedAt: string | null;
  updatedBy: string | null;
  sections: {
    agentRun: BudgetField[];
    blueprintRun: BudgetField[];
    repos: BudgetField[];
  };
}

export interface BudgetSettingsUpdateRequest {
  expectedVersion: number;
  agentRun?: Record<string, number | null>;
  blueprintRun?: Record<string, number | null>;
  repos?: Record<string, number | null>;
}

export type OnboardingState = "pending" | "in_progress" | "done" | "skipped";

export type OnboardingStep = "add-key" | "choose-default" | "done" | null;

export interface OnboardingStatus {
  authEnabled: boolean;
  required: boolean;
  showBanner: boolean;
  canManage: boolean;
  status: OnboardingState;
  step: OnboardingStep;
  hasStoredCredential: boolean;
  hasEnvCredential: boolean;
  configuredProviders: number;
}

export interface OnboardingUpdateRequest {
  status: "in_progress" | "done" | "skipped";
  step?: "add-key" | "choose-default" | "done";
}

// Factory Manager (/api/v1/factories)
export type FactoryStatus = "active" | "paused" | "archived";
export type FactoryDefinitionMode = "auto" | "repo" | "server";
export type FactoryMessageRole = "user" | "assistant" | "system";
export type FactoryKind = "private" | "shared";
export type FactoryRole = "owner" | "manager" | "approver" | "viewer";
export type OrganizationRole = "owner" | "admin" | "member";
export type TeamRole = "admin" | "member";
export type InvitationScope = "instance" | "organization" | "team" | "factory";

export interface OrganizationRecord {
  id: string;
  name: string;
  slug?: string;
  createdBy?: string;
  createdAt: string;
  updatedAt: string;
  role?: OrganizationRole | null;
}

export interface OrganizationMemberRecord {
  id?: string;
  organizationId: string;
  userId: string;
  role: OrganizationRole;
  name?: string;
  email?: string;
  createdAt: string;
}

export interface TeamRecord {
  id: string;
  organizationId: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  role?: TeamRole | OrganizationRole | null;
  memberCount?: number;
}

export interface TeamMemberRecord {
  id?: string;
  teamId: string;
  userId: string;
  role: TeamRole;
  organizationId?: string;
  name?: string;
  email?: string;
  createdAt: string;
}

export interface FactoryMemberRecord {
  id?: string;
  updatedAt?: string;
  factoryId: string;
  userId: string;
  role: FactoryRole;
  name?: string;
  email?: string;
  createdAt: string;
}

export interface OrganizationFactoryMetadata {
  id: string;
  name: string;
  organizationId?: string;
  teamId?: string;
  ownerUserId?: string;
  kind: FactoryKind;
  status: FactoryStatus;
  version: number;
  memberCount?: number;
  createdAt: string;
  updatedAt: string;
}

export interface OrganizationDetailResponse {
  organization: OrganizationRecord;
  members: OrganizationMemberRecord[];
  teams: TeamRecord[];
  factories?: OrganizationFactoryMetadata[];
  settings?: Record<string, unknown>;
  role: OrganizationRole | null;
  factorySettings?: {
    allowTeamDefinitionOverride: boolean;
    allowTeamFactoryOverride?: boolean;
    defaultFactoryDefinition: FactoryConfigInfo | null;
    defaultFactory?: FactoryConfigInfo | null;
  };
  effectiveFactory?: FactoryResolutionInfo;
}

export interface OrganizationFactoryPayload {
  organizationId: string;
  allowTeamDefinitionOverride: boolean;
  allowTeamFactoryOverride?: boolean;
  defaultFactoryDefinition: FactoryConfigInfo | null;
  defaultFactory?: FactoryConfigInfo | null;
  effectiveFactory: FactoryResolutionInfo;
  canManage: boolean;
}

export interface OrganizationFactoryMutationResponse extends OrganizationFactoryPayload {
  ok: boolean;
  saved: boolean;
  diagnostics: SpecDiagnostic[];
  summary?: FactorySummaryInfo;
}

export interface TeamFactoryPayload {
  teamId: string;
  teamName?: string;
  organizationId: string;
  allowTeamDefinitionOverride: boolean;
  allowTeamFactoryOverride?: boolean;
  factoryDefinitionOverride: FactoryConfigInfo | null;
  factoryOverride?: FactoryConfigInfo | null;
  overrideIgnored: boolean;
  effectiveFactory: FactoryResolutionInfo;
  canManage: boolean;
  canClear: boolean;
}

export interface TeamFactoryMutationResponse extends TeamFactoryPayload {
  ok: boolean;
  saved: boolean;
  diagnostics: SpecDiagnostic[];
  summary?: FactorySummaryInfo;
}

export interface EffectiveFactoryResponse {
  organizationId?: string;
  teamId?: string;
  factoryId?: string;
  allowTeamDefinitionOverride?: boolean;
  factoryDefinitionOverride?: FactoryConfigInfo | null;
  overrideIgnored?: boolean;
  effectiveFactory: FactoryResolutionInfo;
}

export interface TeamDetailResponse {
  team: TeamRecord;
  members: TeamMemberRecord[];
  organizationId?: string;
  allowTeamDefinitionOverride?: boolean;
  allowTeamFactoryOverride?: boolean;
  factoryDefinitionOverride?: FactoryConfigInfo | null;
  factoryOverride?: FactoryConfigInfo | null;
  overrideIgnored?: boolean;
  effectiveFactory?: FactoryResolutionInfo;
  canManage?: boolean;
  canClear?: boolean;
}

export interface FactoryUserContextRecord {
  factoryId: string;
  userId: string;
  preferences: Record<string, unknown>;
  sessionSummary?: string;
  createdAt: string;
  updatedAt: string;
}

export interface FactoryInviteCandidate {
  userId: string;
  name: string;
  email: string;
  sourceRole?: string;
}

export interface FactoryRecord {
  id: string;
  name: string;
  organizationId?: string;
  teamId?: string;
  ownerUserId?: string;
  kind?: FactoryKind;
  goal?: string;
  instructions?: string;
  definitionMode: FactoryDefinitionMode;
  definitionName?: string;
  definitionSource?: FactorySource;
  /** 0..N attached repositories (`[]` for docs/research workspaces). */
  repos: RunRepoSpec[];
  status: FactoryStatus;
  version: number;
  leaseOwner?: string;
  leaseExpiresAt?: string;
  lastWakeAt?: string;
  wakeCountWindow: number;
  wakeWindowStartedAt?: string;
  sessionSummary?: string;
  createdAt: string;
  updatedAt: string;
}

export interface FactorySummaryItem {
  factory: FactoryRecord;
  activeRunsCount: number;
  activeBlueprintRunsCount: number;
  openGatesCount: number;
  effectiveFactory?: FactoryResolutionInfo;
}

export interface FactoryToolCallSummary {
  id?: string;
  name: string;
  arguments?: Record<string, unknown>;
  ok?: boolean;
  resultSummary?: string;
  error?: string;
}

export interface FactoryMessageRecord {
  id: string;
  factoryId: string;
  seq: number;
  role: FactoryMessageRole;
  content: string;
  userId?: string;
  toolCalls?: FactoryToolCallSummary[];
  triggerEventIds?: string[];
  usage?: {
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens?: number;
    costUsd?: number;
  };
  createdAt: string;
}

export interface FactoryDetailResponse {
  factory: FactoryRecord;
  effectiveFactory?: FactoryResolutionInfo;
  role?: FactoryRole | null;
  members?: FactoryMemberRecord[];
  managerContext?: FactoryUserContextRecord;
  messages: FactoryMessageRecord[];
  runs: RunRecord[];
  blueprintRuns: BlueprintRunRecord[];
  gates: GateRecord[];
  /** Open AskUserQuestion records from the Factory's runs and tasks. */
  questions?: UserQuestionRecord[];
}

export interface CreateFactoryRequest {
  name: string;
  goal?: string;
  instructions?: string;
  repos?: RunRepoSpec[];
  definitionMode?: FactoryDefinitionMode;
  definitionName?: string;
  organizationId?: string;
  teamId?: string;
}

export interface UpdateFactoryRequest {
  name?: string;
  goal?: string | null;
  instructions?: string | null;
  repos?: RunRepoSpec[];
  definitionMode?: FactoryDefinitionMode;
  definitionName?: string | null;
  status?: FactoryStatus;
  expectedVersion?: number;
}

export type FactoryScheduleKind = "agent" | "blueprint";

export interface FactoryScheduleLaunch {
  prompt: string;
  title?: string;
  repo?: RunRepoSpec;
  worker?: string;
  harness?: string;
  model?: string;
  reasoningLevel?: string;
  runner?: string;
  startStage?: string;
  budget?: TaskBudget | { maxRunTokens?: number; maxRunCostUsd?: number };
}

export interface FactoryScheduleRecord {
  id: string;
  factoryId: string;
  name: string;
  description?: string;
  cron: string;
  enabled: boolean;
  kind: FactoryScheduleKind;
  launch: FactoryScheduleLaunch;
  lastRunAt?: string;
  lastRunId?: string;
  lastError?: string | null;
  createdBy?: string;
  createdAt: string;
  updatedAt: string;
  nextRunAt?: string | null;
}

export interface CreateFactoryScheduleRequest {
  name: string;
  cron: string;
  kind: FactoryScheduleKind;
  prompt: string;
  description?: string;
  enabled?: boolean;
  title?: string;
  repo?: RunRepoSpec;
  worker?: string;
  harness?: string;
  model?: string;
  reasoningLevel?: string;
  runner?: string;
  startStage?: string;
  budget?: TaskBudget | { maxRunTokens?: number; maxRunCostUsd?: number };
}

export interface UpdateFactoryScheduleRequest {
  name?: string;
  cron?: string;
  description?: string | null;
  enabled?: boolean;
  kind?: FactoryScheduleKind;
  prompt?: string | null;
  title?: string | null;
  repo?: RunRepoSpec | null;
  worker?: string | null;
  harness?: string | null;
  model?: string | null;
  reasoningLevel?: string | null;
  runner?: string | null;
  startStage?: string | null;
  budget?: TaskBudget | { maxRunTokens?: number; maxRunCostUsd?: number } | null;
}

export interface FactoryScheduleRunResponse {
  schedule: FactoryScheduleRecord;
  run: RunRecord | BlueprintRunRecord;
  kind: FactoryScheduleKind;
}

// Workspace Project Task Board (/api/v1/workspaces/:id/tasks)
export type TaskStatus =
  | "queued"
  | "in_progress"
  | "needs_you"
  | "in_review"
  | "done"
  | "cancelled";

export type TaskPriority = "low" | "medium" | "high" | "urgent";

export interface TaskPrRef {
  url: string;
  number?: number;
  repo?: string;
  title?: string;
  status?: string;
  state?: "open" | "draft" | "merged" | "closed";
}

export interface TaskRecord {
  id: string;
  factoryId: string;
  taskKey: string;
  parentTaskId?: string;
  title: string;
  description?: string;
  status: TaskStatus;
  priority: TaskPriority;
  tags: string[];
  notes?: string;
  linkedRunIds: string[];
  prRefs: TaskPrRef[];
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface CreateTaskRequest {
  title: string;
  description?: string;
  status?: TaskStatus;
  priority?: TaskPriority;
  parentTaskId?: string;
  tags?: string[];
  notes?: string;
  linkedRunIds?: string[];
  linkedBlueprintRunIds?: string[];
  linkedTaskIds?: string[];
  prRefs?: TaskPrRef[];
  start?: TaskStartRequest;
}

export interface UpdateTaskRequest {
  title?: string;
  description?: string | null;
  status?: TaskStatus;
  priority?: TaskPriority;
  parentTaskId?: string | null;
  tags?: string[];
  notes?: string | null;
  linkedRunIds?: string[];
  linkedBlueprintRunIds?: string[];
  linkedTaskIds?: string[];
  prRefs?: TaskPrRef[];
  expectedVersion?: number;
}

export interface TaskStartBlueprintRequest {
  kind: "blueprint";
  prompt?: string;
  repo?: RunRepoSpec;
  startStage?: string;
  budget?: TaskBudget;
}

export interface TaskStartAgentRequest {
  kind: "agent";
  prompt?: string;
  worker?: string;
  harness?: string;
  model?: string;
  reasoningLevel?: string;
  runner?: string;
  repo?: RunRepoSpec;
  budget?: { maxRunTokens?: number; maxRunCostUsd?: number };
}

export type TaskStartRequest = TaskStartBlueprintRequest | TaskStartAgentRequest;

export interface RunSummary {
  kind: RunKind;
  id: string;
  status: string;
  title?: string;
  prompt?: string;
  factoryId?: string;
  taskId?: string;
  workerName?: string;
  prUrl?: string;
  prRefs?: TaskPrRef[];
  createdAt?: string;
  updatedAt?: string;
  [key: string]: unknown;
}

export interface CreateTaskResponse {
  task: TaskRecord;
  run?: (RunRecord | BlueprintRunRecord) & { kind?: RunKind };
}

export interface TaskRunsResponse {
  runs: RunSummary[];
}

// Workspace Library (/api/v1/workspaces/:id/documents)
export type LibraryDocumentAuthorKind = "human" | "manager" | "foreman" | "worker";

export interface LibraryDocumentRecord {
  id: string;
  factoryId: string;
  path: string;
  contentType: string;
  blobKey: string;
  sizeBytes: number;
  version: number;
  etag: string;
  authorKind: LibraryDocumentAuthorKind;
  authorRunId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface LibraryDocumentRevisionRecord {
  id: string;
  documentId: string;
  version: number;
  blobKey: string;
  sizeBytes: number;
  authorKind: LibraryDocumentAuthorKind;
  authorRunId?: string;
  summary?: string;
  createdAt: string;
}

export interface LibraryDocumentContentResponse {
  document: LibraryDocumentRecord;
  revision?: LibraryDocumentRevisionRecord;
  content: string;
  encoding: "utf-8" | "base64";
}

export interface UpsertLibraryDocumentRequest {
  path: string;
  content: string;
  encoding?: "utf-8" | "base64";
  contentType?: string;
  authorKind?: LibraryDocumentAuthorKind;
  summary?: string;
  expectedVersion?: number;
  expectedEtag?: string;
}

export interface RollbackLibraryDocumentRequest {
  targetVersion: number;
  summary?: string;
  expectedVersion?: number;
  expectedEtag?: string;
}

// Promote Workspace to factory/ PR (/api/v1/workspaces/:id/promote-factory-pr)
export interface GeneratedFactoryFile {
  path: string;
  language: "yaml" | "markdown";
  content: string;
}

export interface PromoteFactoryPrRequest {
  repo?: RunRepoSpec;
  dryRun?: boolean;
  title?: string;
  body?: string;
  allowConcurrentPr?: boolean;
}

export type PromoteFactoryPrResponse =
  | {
      ok: true;
      dryRun: true;
      mode: "create" | "update";
      repo: RepoIdentity;
      files: GeneratedFactoryFile[];
      validation: FactoryEditValidationResponse;
      prTitle: string;
      prBody: string;
      forgeConfigured: boolean;
      canOpenPr: boolean;
      reason?: string;
    }
  | {
      ok: true;
      dryRun: false;
      mode: "create" | "update";
      repo: RepoIdentity;
      files: GeneratedFactoryFile[];
      pr: {
        number: number;
        url: string;
        state: "open" | "draft" | "merged" | "closed";
      };
      branch: string;
      baseBranch: string;
      baseCommit: string;
      pinnedCommit: string;
      changedFiles: string[];
      notices: string[];
      editRevision: string;
    }
  | {
      ok: false;
      code: string;
      error: string;
      repo?: RepoIdentity;
      files?: GeneratedFactoryFile[];
      validation?: FactoryEditValidationResponse;
      problems?: string[];
      prTitle?: string;
      prBody?: string;
      branch?: string;
      existingPr?: FactoryEditPrSummary;
    };

// Outbound webhook notifications (/api/v1/factories/:id/notifications)
export type NotificationKind = "t3code" | "teams" | "generic";
export type NotificationFormat = "t3code" | "teams" | "generic";
export type NotificationDeliveryStatus =
  | "pending"
  | "delivering"
  | "delivered"
  | "failed"
  | "dead";

export interface NotificationDeliverySummary {
  total: number;
  pending: number;
  delivered: number;
  failed: number;
  dead: number;
}

export interface NotificationDelivery {
  id: string;
  subscriptionId: string;
  factoryId: string;
  eventId: string;
  eventType: string;
  payloadJson: string;
  status: NotificationDeliveryStatus;
  attempt: number;
  httpStatus: number | null;
  error: string | null;
  responseMs: number | null;
  nextAttemptAt: string | null;
  createdAt: string;
  deliveredAt: string | null;
}

export interface NotificationSubscription {
  id: string;
  factoryId: string;
  kind: NotificationKind;
  name: string;
  url: string;
  format: NotificationFormat;
  events: string[];
  enabled: boolean;
  hasSecret: boolean;
  secretLast4: string | null;
  createdBy?: string;
  createdAt: string;
  updatedAt: string;
  deliverySummary?: NotificationDeliverySummary;
  lastDelivery?: Pick<
    NotificationDelivery,
    "id" | "eventType" | "status" | "httpStatus" | "attempt" | "error" | "responseMs" | "createdAt" | "deliveredAt"
  > | null;
}

export interface NotificationSubscriptionListResponse {
  subscriptions: NotificationSubscription[];
  notifications?: NotificationSubscription[];
}

export interface NotificationCreateRequest {
  kind: NotificationKind;
  name: string;
  url: string;
  format?: NotificationFormat;
  events?: string[];
  enabled?: boolean;
  secret?: string;
}

export interface NotificationUpdateRequest {
  name?: string;
  url?: string;
  events?: string[];
  enabled?: boolean;
  secret?: string;
  rotateSecret?: boolean;
}

export interface NotificationMutationResponse {
  subscription: NotificationSubscription;
  /** Present only on create / secret rotation, shown once. */
  secret?: string;
}

export interface NotificationDeliveryListResponse {
  subscriptionId: string;
  deliveries: NotificationDelivery[];
}

export interface NotificationDeliveryActionResponse {
  delivery: NotificationDelivery;
  id: string;
  status: NotificationDeliveryStatus;
}

// Security audit log (/api/v1/factories/:id/audit, /api/v1/organizations/:id/audit, /api/v1/admin/audit)
export interface AuditEvent {
  id: string;
  timestamp: string;
  actorUserId?: string;
  actorName?: string;
  actorEmail?: string;
  actorRole?: string;
  action: string;
  targetType: string;
  targetId?: string;
  factoryId?: string;
  organizationId?: string;
  teamId?: string;
  metadata: Record<string, unknown>;
  userAgent?: string;
}

export interface AuditEventListResponse {
  events: AuditEvent[];
  nextCursor?: string;
}

export interface AuditQuery {
  action?: string;
  actor?: string;
  targetType?: string;
  since?: string;
  until?: string;
  cursor?: string;
  limit?: number;
}
