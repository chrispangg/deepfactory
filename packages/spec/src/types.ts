export type DiagnosticSeverity = "error" | "warning";

export interface Diagnostic {
  severity: DiagnosticSeverity;
  code: string;
  message: string;
  file: string;
  line?: number;
  column?: number;
  instancePath?: string;
}

export interface RepositoryDecl {
  owner: string;
  name: string;
  codeForge: string;
  deferred: boolean;
  extensions?: Record<string, unknown>;
}

export interface RepositoryRef {
  owner: string;
  name: string;
  codeForge?: string;
}

export interface McpServerEntry {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  extensions?: Record<string, unknown>;
}

export interface NetworkPolicy {
  allowedHosts?: string[];
  deniedHosts?: string[];
  extensions?: Record<string, unknown>;
}

export interface HarnessAuth {
  source: "secret" | "environment";
  secretName?: string;
}

export interface ResolvedHarness {
  type: string;
  model: string;
  reasoningLevel?: string;
  auth?: HarnessAuth;
  extensions?: Record<string, unknown>;
}

export type ExecutionModel =
  | { kind: "model"; model: string }
  | { kind: "harness"; harness: ResolvedHarness };

export interface HookSource {
  format: string;
  path: string;
  repository?: RepositoryRef;
  strict: boolean;
  onAsk: "deny" | "fail_run";
  allowDeferred: boolean;
  extensions?: Record<string, unknown>;
}

export type WorkerRole =
  | "foreman"
  | "triage"
  | "spec"
  | "implement"
  | "review"
  | "verify"
  | "custom";

export interface ResolvedSkill {
  name: string;
  scope: "factory" | "worker";
  relativePath: string;
  content: string;
}

export interface ResolvedRunner {
  name: string;
  description?: string;
  os: "linux" | "macos" | "windows";
  arch?: "x86_64" | "aarch64";
  linux?: {
    dockerImage: string;
    registryCredentialSecretName?: string;
  };
  mac?: {
    version?: string;
  };
  instanceShape?: {
    vcpus: number;
    memoryGb: number;
  };
  capabilities: {
    computerUse: boolean;
  };
  setupCommands: string[];
  /** Deterministic SHA-256 hash for image layer & warm-pool caching. */
  runnerHash: string;
  extensions?: Record<string, unknown>;
}

export interface ResolvedWorker {
  name: string;
  role: WorkerRole;
  description?: string;
  prompt: string;
  execution: ExecutionModel;
  runner?: string;
  secrets: string[];
  mcpServers: Record<string, McpServerEntry>;
  requiredRepos: RepositoryDecl[];
  skills: ResolvedSkill[];
  hooks: HookSource[];
  networkPolicy: NetworkPolicy | null;
  spawnableBy: string[];
  extensions?: Record<string, unknown>;
}

export interface BlueprintEdge {
  stage: string;
  when?: string;
}

export interface BlueprintGate {
  name: string;
  when?: string;
  prompt: string;
  outputs: string;
}

export interface BlueprintLeafStage {
  kind: "leaf";
  name: string;
  displayName?: string;
  description?: string;
  worker: string;
  inputs?: string;
  outputs?: string;
  prompt: string;
  promptFile?: string;
  gates: BlueprintGate[];
  to: BlueprintEdge[];
  extensions?: Record<string, unknown>;
}

export interface BlueprintScopeStage {
  kind: "scope";
  name: string;
  displayName?: string;
  description?: string;
  worker: string;
  inputs?: string;
  outputs?: string;
  gates: BlueprintGate[];
  start: BlueprintEdge[];
  stages: Record<string, ResolvedBlueprintStage>;
  /**
   * Lists of stages that run at the same time, from `x-deepfactory.parallel`. Each list follows the
   * order of the stages' `to`, and the server merges their work before it goes on.
   */
  parallel?: string[][];
  to: BlueprintEdge[];
  extensions?: Record<string, unknown>;
}

export type ResolvedBlueprintStage = BlueprintLeafStage | BlueprintScopeStage;

export interface ResolvedBlueprint {
  worker: string;
  start: BlueprintEdge[];
  stages: Record<string, ResolvedBlueprintStage>;
  /** Like `parallel` of a group, for the stages at the top. */
  parallel?: string[][];
  /** Flat index of every stage name across nested scopes for O(1) lookup. */
  stageIndex: Record<string, { scopePath: string[]; worker: string; kind: "leaf" | "scope" }>;
  extensions?: Record<string, unknown>;
}

export interface AutomationTrigger {
  provider: string;
  event: string;
  filter?: Record<string, unknown>;
  schedule?: {
    name?: string;
    cron: string;
  };
}

export interface ResolvedAutomation {
  name: string;
  displayName?: string;
  enabled: boolean;
  prompt: string;
  target:
    | {
        kind: "worker";
        worker: string;
        execution: ExecutionModel;
        runner?: string;
        secrets: string[];
        mcpServers: Record<string, McpServerEntry>;
        requiredRepos: RepositoryDecl[];
      }
    | {
        kind: "stage";
        stage: string;
      };
  triggers: AutomationTrigger[];
  extensions?: Record<string, unknown>;
}

export interface ResolvedWebhook {
  name: string;
  authMode: "token" | "url-token" | "signature";
  signatureScheme?: string;
  secretName: string;
  deliveryIdHeader?: string;
  enabled: boolean;
  extensions?: Record<string, unknown>;
}

export interface ScorerLabel {
  value: string;
  score: number;
  description?: string;
}

export interface ResolvedScorer {
  slug: string;
  name: string;
  description?: string;
  rubric: string;
  target:
    | { kind: "workers"; workers: string[] }
    | { kind: "stages"; stages: string[] }
    | { kind: "task" };
  output: "classification";
  labels: ScorerLabel[];
  passingScore: number;
  samplingRate: number;
  model?: string;
  runner?: string;
  secrets: string[];
  mcpServers: Record<string, McpServerEntry>;
  extensions?: Record<string, unknown>;
}

export interface ResolvedBenchmarkTask {
  slug: string;
  title: string;
  prompt: string;
  successCriteria: string;
  tags: string[];
  startingRepoRefs: Array<{
    codeForge: string;
    owner: string;
    repo: string;
    ref: string;
  }>;
}

export interface ResolvedBenchmarkSuite {
  slug: string;
  name: string;
  description?: string;
  target:
    | { kind: "worker"; worker: string }
    | { kind: "stage"; stage: string }
    | { kind: "task" };
  correctnessScorer?: {
    runner?: string;
    model?: string;
  };
  configurations: Array<{
    name: string;
    workers: Array<{
      worker: string;
      execution: ExecutionModel;
    }>;
  }>;
  tasks: ResolvedBenchmarkTask[];
}

export type CoordinatorDefaultDispatch = "worker" | "blueprint" | "auto";

export interface ResolvedCoordinatorConfig {
  defaultDispatch?: CoordinatorDefaultDispatch;
  workers?: string[];
  boardColumns?: string[];
}

export interface CompiledFactory {
  schemaVersion: "0.2.0";
  rootDir: string;
  name: string;
  description?: string;
  codeForges: string[];
  repositories: RepositoryDecl[];
  secrets: string[];
  mcpServers: Record<string, McpServerEntry>;
  networkPolicy: NetworkPolicy | null;
  integrations: Array<{ type: string; extensions?: Record<string, unknown> }>;
  cloudProviders?: Record<string, unknown>;
  foreman: string;
  workers: Record<string, ResolvedWorker>;
  runners: Record<string, ResolvedRunner>;
  skills: ResolvedSkill[];
  blueprint?: ResolvedBlueprint;
  /** Declarative Foreman Coordinator settings parsed from `x-deepfactory.coordinator`. */
  coordinator?: ResolvedCoordinatorConfig;
  automations: Record<string, ResolvedAutomation>;
  webhooks: Record<string, ResolvedWebhook>;
  scorers: Record<string, ResolvedScorer>;
  benchmarks: Record<string, ResolvedBenchmarkSuite>;
  extensions?: Record<string, unknown>;
}

export interface CompileOptions {
  /**
   * Per SPEC.md hook enforcement rules, runtimes that cannot enforce hooks MUST reject runs.
   * Defaults to false (fail-closed) in v1.
   */
  allowUnsupportedHooks?: boolean;
  /**
   * Per SPEC.md §4.1, runtimes that cannot resolve authored imports/extends MUST report an error.
   * Defaults to false (fail-closed) in v1.
   */
  allowUnsupportedExtends?: boolean;
  /**
   * Allow Open Factory Spec v0.2.0 features that validate against the schema but are not executed
   * by this runtime (multi-repo checkouts per run, `integrations`, `cloudProviders`, and
   * `capabilities.computerUse`). Defaults to false (fail-closed).
   */
  allowUnsupportedFeatures?: boolean;
  /**
   * Optional boundary root for local-file `extends` resolution (defaults to the Factory root).
   */
  extendsRootDir?: string;
}

export type CompileResult =
  | { ok: true; factory: CompiledFactory; diagnostics: Diagnostic[] }
  | { ok: false; diagnostics: Diagnostic[] };
