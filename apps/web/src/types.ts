export interface BlueprintGraphNode {
  id: string;
  label: string;
  kind: "start" | "end" | "leaf" | "scope";
  worker?: string;
  scopePath: string[];
  gates: Array<{ name: string; prompt: string; outputs: string; when?: string }>;
  prompt?: string;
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

export interface FactoryResponse {
  factory: FactoryInfo;
  blueprintGraph: BlueprintGraphPayload;
}

export interface ScopeFrame {
  scopePath: string[];
  currentStage: string;
  scopeWorker: string;
  activeSessionId?: string;
}

export interface TaskRecord {
  id: string;
  snapshotId: string;
  triggerSource: string;
  prompt: string;
  status: "queued" | "running" | "waiting_on_gate" | "completed" | "failed" | "cancelled";
  scopeStack: ScopeFrame[];
  createdAt: string;
  updatedAt: string;
}

export interface RunRepoSpec {
  codeForge?: "github" | "gitlab" | "azure-devops" | "bitbucket";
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
  pushed: boolean;
  prUrl?: string;
  prNumber?: number;
}

export type RunStatus =
  | "queued"
  | "running"
  | "paused_on_gate"
  | "succeeded"
  | "failed"
  | "cancelled";

export interface RunRecord {
  id: string;
  taskId?: string;
  parentRunId?: string;
  scopePath: string[];
  stageName?: string;
  title?: string;
  triggerSource?: string;
  externalRef?: string;
  factoryName?: string;
  workerName: string;
  harnessType: string;
  harnessSessionId?: string;
  model?: string;
  reasoningLevel?: string;
  runnerName?: string;
  sandboxTarget?: string;
  repoSpec?: RunRepoSpec;
  workspaceSnapshotKey?: string;
  gitOutcome?: RunGitOutcome;
  status: RunStatus;
  inputs?: Record<string, unknown>;
  outputs?: Record<string, unknown>;
  usage?: {
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens?: number;
    costUsd?: number;
  };
  cancelRequestedAt?: string;
  errorCode?: string;
  errorMessage?: string;
  createdAt?: string;
  startedAt: string;
  finishedAt?: string;
  updatedAt?: string;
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

export interface RunDetailResponse {
  run: RunRecord;
  messages: RunMessageRecord[];
  eventsCount: number;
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
  taskId: string;
  runId: string;
  stageName: string;
  gateName: string;
  prompt: string;
  expectedOutputs: string;
  status: "open" | "answered" | "cancelled";
  checkpointKey?: string;
  responseAnswer?: string;
  responseNote?: string;
  answeredBy?: string;
  createdAt: string;
  answeredAt?: string;
}

export interface EventRecord {
  seq: number;
  taskId?: string;
  runId?: string;
  stageName?: string;
  event: Record<string, unknown> & { kind: string };
  ts: string;
}

export interface ScoreRecord {
  id: string;
  taskId: string;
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

export interface TaskListItem {
  task: TaskRecord;
  runsCount: number;
  activeStage?: string;
  openGate?: GateRecord;
  scores: ScoreRecord[];
}

export interface TaskDetailResponse {
  task: TaskRecord;
  runs: RunRecord[];
  gates: GateRecord[];
  events: EventRecord[];
  scores: ScoreRecord[];
}

export interface EnrichedGate {
  gate: GateRecord;
  taskPrompt: string;
  taskStatus: string;
  stageOutput?: string;
}

export interface ScoresResponse {
  scores: Array<{ score: ScoreRecord; taskPrompt: string }>;
  summary: {
    total: number;
    passed: number;
    failed: number;
    passRate: number | null;
    avgScore: number | null;
  };
}
