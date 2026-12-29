import type {
  FactorySourceFile,
  RepoIdentity,
  RunRepoSpec,
  WorkspaceRecord,
} from "@deepagentsdk/factory-protocol";
import type { CompiledFactory } from "@deepagentsdk/factory-spec";
import type { SecretRedactor } from "./auth-guardrails.ts";

export interface GeneratedWorkspaceFactoryFile {
  path: string;
  language: "yaml" | "markdown";
  content: string;
}

export interface BuildWorkspaceFactoryFilesInput {
  workspace: WorkspaceRecord;
  repo: RepoIdentity;
  serverFactory: CompiledFactory;
  allowedAgents: readonly string[];
  existingFiles?: readonly FactorySourceFile[];
  memoryMd?: string;
  preferencesMd?: string;
  redactors?: readonly SecretRedactor[];
}

export interface BuildWorkspaceFactoryFilesResult {
  files: GeneratedWorkspaceFactoryFile[];
  edits: Record<string, string>;
  prTitle: string;
  prBody: string;
  mode: "create" | "update";
}

const DEFAULT_MODEL_BY_HARNESS: Record<string, string> = {
  "claude-code": "claude-sonnet-4-6",
  codex: "gpt-5-codex",
  opencode: "claude-sonnet-4-6",
  "gemini-cli": "gemini-2.5-pro",
  pi: "claude-sonnet-4-6",
  mock: "mock-model",
};

function redactAll(value: string, redactors: readonly SecretRedactor[] | undefined): string {
  if (!redactors || redactors.length === 0) return value;
  return redactors.reduce((acc, r) => r.redactString(acc), value);
}

function sanitizeFactorySlug(name: string): string {
  const cleaned = name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/[-_.]+$/, "")
    .slice(0, 48);
  return cleaned || "workspace-factory";
}

function pickDefaultHarness(
  serverFactory: CompiledFactory,
  allowedAgents: readonly string[],
): { type: string; model: string; reasoningLevel?: string } {
  const allowSet = new Set(allowedAgents);
  const foremanWorker = serverFactory.workers[serverFactory.foreman];
  if (foremanWorker?.execution.kind === "harness") {
    const h = foremanWorker.execution.harness;
    if (allowSet.size === 0 || allowSet.has(h.type)) {
      return {
        type: h.type,
        model: h.model,
        ...(h.reasoningLevel ? { reasoningLevel: h.reasoningLevel } : {}),
      };
    }
  }
  const fallbackWorker = Object.values(serverFactory.workers).find(
    (w) => w.execution.kind === "harness" && (allowSet.size === 0 || allowSet.has(w.execution.harness.type)),
  );
  if (fallbackWorker?.execution.kind === "harness") {
    const h = fallbackWorker.execution.harness;
    return {
      type: h.type,
      model: h.model,
      ...(h.reasoningLevel ? { reasoningLevel: h.reasoningLevel } : {}),
    };
  }
  const chosenType = allowedAgents[0] ?? "claude-code";
  return {
    type: chosenType,
    model: DEFAULT_MODEL_BY_HARNESS[chosenType] ?? "claude-sonnet-4-6",
  };
}

function trimLibraryExcerpt(content: string | undefined, maxChars: number): string | undefined {
  if (!content) return undefined;
  const trimmed = content.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars).trimEnd()}\n\n_(truncated for factory promotion)_`;
}

function buildFactoryForemanMd(input: {
  workspaceName: string;
  repoLabel: string;
  goal?: string;
  instructions?: string;
  preferencesMd?: string;
  memoryMd?: string;
}): string {
  const description = input.goal
    ? `Factory Foreman for ${input.workspaceName}: ${input.goal.replace(/\s+/g, " ").slice(0, 140)}`
    : `Factory Foreman for ${input.workspaceName} (${input.repoLabel}).`;

  const sections: string[] = [
    "---",
    `description: ${JSON.stringify(description)}`,
    "workerRole: foreman",
    "---",
    `You are the Factory Foreman for **${input.workspaceName}** (\`${input.repoLabel}\`).`,
    "",
    "You manage each work item through its Blueprint: read stage outputs, choose the next declared stage or finish, open human approval gates, relay questions, and return concise handoffs. Implementation and review are delegated to the assigned workers (`builder`, `reviewer`); do not do their work yourself.",
  ];

  if (input.goal) {
    sections.push("", "## Goal", "", input.goal);
  }
  if (input.instructions) {
    sections.push("", "## Standing Instructions", "", input.instructions);
  }
  if (input.preferencesMd) {
    sections.push("", "## Team Preferences", "", input.preferencesMd);
  }
  if (input.memoryMd) {
    sections.push("", "## Workspace Memory", "", input.memoryMd);
  }

  sections.push(
    "",
    "## Work-Item Rules",
    "",
    "- Follow the Blueprint's declared transitions and never bypass a human approval gate.",
    "- Keep the work item's conversation clear: what was asked, what workers returned, and what happens next.",
    "- Summarize outcomes clearly with PR links and verification evidence.",
    "",
  );
  return sections.join("\n");
}

function buildBuilderWorkerMd(input: {
  workspaceName: string;
  repoLabel: string;
  instructions?: string;
}): string {
  const lines = [
    "---",
    `description: ${JSON.stringify(`Implementation engineer worker for ${input.repoLabel}.`)}`,
    "workerRole: implement",
    "---",
    `You are an implementation engineer for **${input.workspaceName}** (\`${input.repoLabel}\`).`,
    "",
    "Implement the assigned task cleanly, add or update unit/integration tests, run the repository's verification checks, and prepare a concise pull request summary.",
  ];
  if (input.instructions) {
    lines.push("", "## Standing Instructions", "", input.instructions);
  }
  lines.push("");
  return lines.join("\n");
}

function buildReviewerWorkerMd(input: { workspaceName: string; repoLabel: string }): string {
  return [
    "---",
    `description: ${JSON.stringify(`Code review and verification specialist for ${input.repoLabel}.`)}`,
    "workerRole: review",
    "---",
    `You are a code reviewer and verification specialist for **${input.workspaceName}** (\`${input.repoLabel}\`).`,
    "",
    "Audit diffs for correctness, edge cases, security boundaries, test coverage, and documentation parity. Report concrete findings with exact file paths.",
    "",
  ].join("\n");
}

/**
 * Generates an Open Factory Spec `v0.2.0` `factory/` file set from a zero-YAML Factory Manager workspace.
 * When `existingFiles` already contains a repo factory, preserves existing manifests/blueprints and
 * updates the Factory Foreman worker instructions instead of overwriting unrelated files.
 */
export function buildWorkspaceFactoryFiles(
  input: BuildWorkspaceFactoryFilesInput,
): BuildWorkspaceFactoryFilesResult {
  const { workspace, repo, serverFactory, allowedAgents, existingFiles, redactors } = input;
  const repoLabel = `${repo.owner}/${repo.name}`;
  const cleanName = redactAll(workspace.name.trim(), redactors);
  const cleanGoal = workspace.goal?.trim() ? redactAll(workspace.goal.trim(), redactors) : undefined;
  const cleanInstructions = workspace.instructions?.trim()
    ? redactAll(workspace.instructions.trim(), redactors)
    : undefined;
  const cleanPreferences = trimLibraryExcerpt(
    input.preferencesMd ? redactAll(input.preferencesMd, redactors) : undefined,
    4_000,
  );
  const cleanMemory = trimLibraryExcerpt(
    input.memoryMd ? redactAll(input.memoryMd, redactors) : undefined,
    4_000,
  );

  const hasExistingFactory = Boolean(existingFiles?.some((f) => f.path === "factory.yaml"));

  if (hasExistingFactory && existingFiles) {
    const existingForemanPath =
      existingFiles.find((f) => /^workers\/[^/]+\/worker\.md$/.test(f.path) && f.content.includes("workerRole: foreman"))
        ?.path ??
      existingFiles.find((f) => f.path === "workers/foreman/worker.md")?.path ??
      "workers/foreman/worker.md";

    const foremanContent = buildFactoryForemanMd({
      workspaceName: cleanName,
      repoLabel,
      goal: cleanGoal,
      instructions: cleanInstructions,
      preferencesMd: cleanPreferences,
      memoryMd: cleanMemory,
    });

    const files: GeneratedWorkspaceFactoryFile[] = [
      { path: existingForemanPath, language: "markdown", content: foremanContent },
    ];
    const edits: Record<string, string> = { [existingForemanPath]: foremanContent };

    return {
      mode: "update",
      files,
      edits,
      prTitle: `Promote workspace "${cleanName}" instructions to factory/`,
      prBody: [
        `Promotes standing instructions and workspace context from DeepFactory workspace **${cleanName}** (\`${workspace.id}\`) into \`factory/${existingForemanPath}\`.`,
        "",
        "### Proposed files",
        `- \`factory/${existingForemanPath}\``,
        "",
        "Validated against Open Factory Spec `v0.2.0` and this server's repo-factory limits.",
      ].join("\n"),
    };
  }

  const slug = sanitizeFactorySlug(cleanName);
  const description = cleanGoal
    ? cleanGoal.replace(/\s+/g, " ").slice(0, 200)
    : `Open Factory Spec v0.2.0 factory promoted from DeepFactory workspace ${cleanName}.`;
  const harness = pickDefaultHarness(serverFactory, allowedAgents);

  const yamlLines = [
    'schemaVersion: "0.2.0"',
    `name: ${slug}`,
    `description: ${JSON.stringify(description)}`,
    "",
    "codeForges:",
    `  - ${repo.codeForge}`,
    "",
    "repositories:",
    `  - owner: ${JSON.stringify(repo.owner)}`,
    `    name: ${JSON.stringify(repo.name)}`,
    "",
    "workerDefaults:",
    "  harness:",
    `    type: ${harness.type}`,
    `    model: ${JSON.stringify(harness.model)}`,
    ...(harness.reasoningLevel ? [`    reasoningLevel: ${harness.reasoningLevel}`] : []),
    "    auth:",
    "      source: environment",
    "",
    "blueprint:",
    "  worker: foreman",
    "  start:",
    "    to: plan",
    "  stages:",
    "    plan:",
    "      worker: foreman",
    "      prompt: Inspect the request and repository, outline a concise implementation plan, and hand off to builder.",
    "      to: implement",
    "    implement:",
    "      worker: builder",
    "      prompt: Implement the planned changes, add or update tests, and run repository verification.",
    "      to: review",
    "    review:",
    "      worker: reviewer",
    "      prompt: Review the diff for correctness, edge cases, tests, and documentation before handoff.",
    "      to: handoff",
    "    handoff:",
    "      worker: foreman",
    "      prompt: Summarize the verified outcome clearly and include PR or artifact links.",
    "      to: end",
    "",
  ];

  const factoryYaml = yamlLines.join("\n");
  const foremanMd = buildFactoryForemanMd({
    workspaceName: cleanName,
    repoLabel,
    goal: cleanGoal,
    instructions: cleanInstructions,
    preferencesMd: cleanPreferences,
    memoryMd: cleanMemory,
  });
  const builderMd = buildBuilderWorkerMd({
    workspaceName: cleanName,
    repoLabel,
    instructions: cleanInstructions,
  });
  const reviewerMd = buildReviewerWorkerMd({
    workspaceName: cleanName,
    repoLabel,
  });

  const files: GeneratedWorkspaceFactoryFile[] = [
    { path: "factory.yaml", language: "yaml", content: factoryYaml },
    { path: "workers/foreman/worker.md", language: "markdown", content: foremanMd },
    { path: "workers/builder/worker.md", language: "markdown", content: builderMd },
    { path: "workers/reviewer/worker.md", language: "markdown", content: reviewerMd },
  ];

  const edits: Record<string, string> = {};
  for (const file of files) {
    edits[file.path] = file.content;
  }

  return {
    mode: "create",
    files,
    edits,
    prTitle: `Add factory/ configuration promoted from workspace "${cleanName}"`,
    prBody: [
      `Promotes DeepFactory workspace **${cleanName}** (\`${workspace.id}\`) into a versioned Open Factory Spec \`v0.2.0\` \`factory/\` folder for \`${repoLabel}\`.`,
      "",
      "### Proposed files",
      ...files.map((f) => `- \`factory/${f.path}\``),
      "",
      "Includes Factory Foreman project context, specialist `builder` and `reviewer` workers, and a starter `plan -> implement -> review -> handoff` Blueprint you can extend with human approval gates.",
    ].join("\n"),
  };
}

export function resolvePromoteTargetRepo(
  workspace: WorkspaceRecord,
  requested?: RunRepoSpec,
): { ok: true; repo: RepoIdentity; baseBranch?: string } | { ok: false; error: string } {
  const candidate = requested ?? workspace.repos[0];
  if (!candidate) {
    return {
      ok: false,
      error: "Attach a repository to this workspace (or pass 'repo') before promoting to factory/.",
    };
  }
  const owner = candidate.owner?.trim();
  const name = candidate.name?.trim();
  if (!owner || !name) {
    return {
      ok: false,
      error: "Target repository must include both 'owner' and 'name' to promote a factory/ PR.",
    };
  }
  const codeForge = candidate.codeForge ?? "github";
  return {
    ok: true,
    repo: { codeForge, owner, name },
    ...(candidate.baseBranch?.trim() ? { baseBranch: candidate.baseBranch.trim() } : {}),
  };
}
