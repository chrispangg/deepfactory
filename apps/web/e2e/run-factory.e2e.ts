import type {
  BlueprintGraphPayload,
  RunFactoryResponse,
  BlueprintRunDetailResponse,
} from "../src/types/api";
import { expect, expectNoSidewaysScroll, test } from "./fixtures";

/** Builds a realistic 32-stage nested grouped Blueprint matching the large-blueprint design. */
function build32StageFixture(): {
  detail: BlueprintRunDetailResponse;
  runFactory: RunFactoryResponse;
} {
  const leaf = (
    id: string,
    label: string,
    scopePath: string[],
    worker: string,
    extra: Partial<BlueprintGraphPayload["nodes"][number]> = {},
  ): BlueprintGraphPayload["nodes"][number] => ({
    id,
    label,
    displayName: label,
    kind: "leaf",
    worker,
    scopePath,
    gates: [],
    prompt: `Carry out the ${label.toLowerCase()} step and verify outputs before moving on.`,
    ...extra,
  });

  const group = (
    id: string,
    label: string,
    scopePath: string[],
  ): BlueprintGraphPayload["nodes"][number] => ({
    id,
    label,
    displayName: label,
    kind: "scope",
    worker: "foreman",
    scopePath,
    gates: [],
  });

  const nodes: BlueprintGraphPayload["nodes"] = [
    { id: "__start__", label: "Start", kind: "start", scopePath: [], gates: [] },
    group("plan", "Plan", []),
    leaf("triage", "Triage", ["plan"], "planner"),
    leaf("read_code", "Read code", ["plan"], "planner"),
    leaf("requirements", "Requirements", ["plan"], "planner"),
    leaf("data_model", "Data model", ["plan"], "planner"),
    leaf("api_shape", "API shape", ["plan"], "planner"),
    leaf("ui_plan", "UI plan", ["plan"], "planner"),
    leaf("edge_cases", "Edge cases", ["plan"], "planner"),
    leaf("plan_review", "Plan review", ["plan"], "reviewer", {
      gates: [
        {
          name: "plan_signoff",
          when: "When the plan changes API contracts or database tables.",
          prompt: "Approve the technical plan before implementation starts.",
          outputs: "'approved' or 'revise'",
        },
      ],
    }),
    group("build", "Build", []),
    group("backend", "Backend", ["build"]),
    leaf("schema", "Schema", ["build", "backend"], "builder"),
    leaf("migration", "Migration", ["build", "backend"], "builder"),
    leaf("endpoints", "Endpoints", ["build", "backend"], "builder"),
    leaf("auth_checks", "Auth checks", ["build", "backend"], "builder"),
    leaf("background_jobs", "Background jobs", ["build", "backend"], "builder"),
    group("frontend", "Frontend", ["build"]),
    leaf("components", "Components", ["build", "frontend"], "builder"),
    leaf("ui", "UI", ["build", "frontend"], "builder", {
      prompt:
        "Build the cart views for desktop and phone. Keep every action keyboard-accessible and match the existing spacing tokens.",
      promptFile: "stages/ui.md",
      inputs: "Approved UI plan and shared component library.",
      outputs: "Responsive cart views ready for design review.",
    }),
    leaf("empty_states", "Empty states", ["build", "frontend"], "builder"),
    leaf("accessibility", "Accessibility", ["build", "frontend"], "builder"),
    leaf("design_check", "Design check", ["build", "frontend"], "reviewer", {
      prompt: "Check desktop and phone screenshots against the design system; send back to UI if layout breaks.",
    }),
    group("emails_and_help", "Emails and help", ["build"]),
    leaf("emails", "Emails", ["build", "emails_and_help"], "writer"),
    leaf("help_docs", "Help docs", ["build", "emails_and_help"], "writer"),
    leaf("changelog_draft", "Changelog draft", ["build", "emails_and_help"], "writer"),
    group("verify", "Verify", []),
    leaf("unit_tests", "Unit tests", ["verify"], "builder"),
    leaf("integration_tests", "Integration tests", ["verify"], "builder"),
    leaf("browser_tests", "Browser tests", ["verify"], "builder"),
    leaf("security_review", "Security review", ["verify"], "reviewer"),
    leaf("performance_check", "Performance check", ["verify"], "reviewer"),
    leaf("test_review", "Test review", ["verify"], "reviewer"),
    group("release", "Release", []),
    leaf("release_notes", "Release notes", ["release"], "writer"),
    leaf("rollout_plan", "Rollout plan", ["release"], "foreman"),
    leaf("staging_deploy", "Staging deploy", ["release"], "foreman"),
    leaf("smoke_test", "Smoke test", ["release"], "reviewer"),
    leaf("publish", "Publish", ["release"], "foreman", {
      prompt: "Tag the release, publish release notes, and verify production health checks.",
    }),
    { id: "__end__", label: "End", kind: "end", scopePath: [], gates: [] },
  ];

  const edge = (source: string, target: string, when?: string) => ({
    id: `${source}>${target}`,
    source,
    target,
    ...(when ? { when } : {}),
    conditional: Boolean(when),
  });

  const blueprintGraph: BlueprintGraphPayload = {
    rootWorker: "foreman",
    nodes,
    edges: [
      edge("__start__", "plan"),
      edge("plan", "triage"),
      edge("triage", "read_code"),
      edge("read_code", "requirements"),
      edge("requirements", "data_model"),
      edge("data_model", "api_shape"),
      edge("api_shape", "ui_plan"),
      edge("ui_plan", "edge_cases"),
      edge("edge_cases", "plan_review"),
      edge("plan_review", "requirements", "If gaps are found in requirements."),
      edge("plan", "build"),
      edge("build", "backend"),
      edge("backend", "schema"),
      edge("schema", "migration"),
      edge("migration", "endpoints"),
      edge("endpoints", "auth_checks"),
      edge("auth_checks", "background_jobs"),
      edge("backend", "frontend"),
      edge("frontend", "components"),
      edge("components", "ui"),
      edge("ui", "empty_states"),
      edge("empty_states", "accessibility"),
      edge("accessibility", "design_check"),
      edge("design_check", "ui", "If layout or spacing needs another pass."),
      edge("ui", "design_check", "Ready for visual check."),
      edge("frontend", "emails_and_help"),
      edge("emails_and_help", "emails"),
      edge("emails", "help_docs"),
      edge("help_docs", "changelog_draft"),
      edge("build", "verify"),
      edge("verify", "unit_tests"),
      edge("unit_tests", "integration_tests"),
      edge("integration_tests", "browser_tests"),
      edge("browser_tests", "security_review"),
      edge("security_review", "performance_check"),
      edge("performance_check", "test_review"),
      edge("test_review", "unit_tests", "If coverage is missing."),
      edge("verify", "release"),
      edge("release", "release_notes"),
      edge("release_notes", "rollout_plan"),
      edge("rollout_plan", "staging_deploy"),
      edge("staging_deploy", "smoke_test"),
      edge("smoke_test", "publish"),
      edge("smoke_test", "staging_deploy", "If smoke test fails."),
      edge("release", "__end__"),
    ],
  };

  const definitionSource = {
    codeForge: "github",
    owner: "acme",
    name: "shop",
    branch: "main",
    commit: "c493509a1b2c3d4e5f60718293a4b5c6d7e8f901",
  };

  const completedStages = [
    ["triage", ["plan"]],
    ["read_code", ["plan"]],
    ["requirements", ["plan"]],
    ["data_model", ["plan"]],
    ["api_shape", ["plan"]],
    ["ui_plan", ["plan"]],
    ["edge_cases", ["plan"]],
    ["plan_review", ["plan"]],
    ["schema", ["build", "backend"]],
    ["migration", ["build", "backend"]],
    ["endpoints", ["build", "backend"]],
    ["auth_checks", ["build", "backend"]],
    ["background_jobs", ["build", "backend"]],
    ["components", ["build", "frontend"]],
  ] as const;

  const baseTime = Date.parse("2026-12-25T05:00:00.000Z");
  const runs: BlueprintRunDetailResponse["runs"] = completedStages.map(([name, scopePath], idx) => ({
    id: `run_32_${name}`,
    blueprintRunId: "task_32_large_shop",
    scopePath: [...scopePath],
    stageName: name,
    definitionName: "shop-factory",
    definitionSource,
    workerName: scopePath[0] === "plan" ? "planner" : "builder",
    harnessType: "claude-code",
    model: "claude-sonnet-4-6",
    status: "succeeded",
    startedAt: new Date(baseTime + idx * 60_000).toISOString(),
    finishedAt: new Date(baseTime + (idx + 1) * 60_000).toISOString(),
  }));

  runs.push(
    {
      id: "run_32_ui_1",
      blueprintRunId: "task_32_large_shop",
      scopePath: ["build", "frontend"],
      stageName: "ui",
      definitionName: "shop-factory",
      definitionSource,
      workerName: "builder",
      harnessType: "claude-code",
      model: "claude-sonnet-4-6",
      status: "succeeded",
      startedAt: new Date(baseTime + 15 * 60_000).toISOString(),
      finishedAt: new Date(baseTime + 17 * 60_000).toISOString(),
    },
    {
      id: "run_32_design_check",
      blueprintRunId: "task_32_large_shop",
      scopePath: ["build", "frontend"],
      stageName: "design_check",
      definitionName: "shop-factory",
      definitionSource,
      workerName: "reviewer",
      harnessType: "claude-code",
      model: "claude-sonnet-4-6",
      status: "succeeded",
      startedAt: new Date(baseTime + 17 * 60_000).toISOString(),
      finishedAt: new Date(baseTime + 18 * 60_000).toISOString(),
    },
    {
      id: "run_32_ui_2",
      blueprintRunId: "task_32_large_shop",
      scopePath: ["build", "frontend"],
      stageName: "ui",
      definitionName: "shop-factory",
      definitionSource,
      workerName: "builder",
      harnessType: "codex",
      model: "gpt-5-codex",
      status: "running",
      startedAt: new Date(baseTime + 18 * 60_000).toISOString(),
      leaseExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
    },
  );

  const stages: NonNullable<BlueprintRunDetailResponse["stages"]> = [
    ...completedStages.map(([name, scopePath]) => ({
      name,
      scopePath: [...scopePath],
      runId: `run_32_${name}`,
      status: "succeeded" as const,
      startedAt: new Date(baseTime).toISOString(),
      visits: 1,
    })),
    {
      name: "design_check",
      scopePath: ["build", "frontend"],
      runId: "run_32_design_check",
      status: "succeeded",
      startedAt: new Date(baseTime + 17 * 60_000).toISOString(),
      visits: 1,
    },
    {
      name: "ui",
      scopePath: ["build", "frontend"],
      runId: "run_32_ui_2",
      status: "running",
      startedAt: new Date(baseTime + 18 * 60_000).toISOString(),
      leaseExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
      visits: 2,
      sentBackBy: "design_check",
    },
  ];

  const events: BlueprintRunDetailResponse["events"] = [
    {
      seq: 1,
      blueprintRunId: "task_32_large_shop",
      runId: "run_32_ui_2",
      stageName: "ui",
      ts: new Date(baseTime + 18 * 60_000 + 5_000).toISOString(),
      event: {
        kind: "assistant_text",
        text: "Adjusting the phone cart footer spacing after design check feedback.",
      },
    },
  ];

  const detail: BlueprintRunDetailResponse = {
    task: {
      id: "task_32_large_shop",
      snapshotId: "snap_32_c493509",
      definitionSource,
      triggerSource: "web",
      prompt: "Add saved carts with phone drawer and checkout handoff",
      status: "running",
      scopeStack: [{ scopePath: ["build", "frontend"], currentStage: "ui", scopeWorker: "builder" }],
      createdAt: new Date(baseTime).toISOString(),
      updatedAt: new Date(baseTime + 19 * 60_000).toISOString(),
    },
    runs,
    stages,
    gates: [],
    events,
    scores: [],
    blueprintGraph,
  };

  const factoryYaml = `schemaVersion: "0.2.0"
name: shop-factory
description: Pinned 32-stage factory in acme/shop at c493509.
blueprint:
  worker: foreman
  start:
    to: plan
`;
  const uiStageMd = `# UI Stage

Build the cart views for desktop and phone.
Keep every action keyboard-accessible and match the existing spacing tokens.
`;
  const builderYaml = `name: builder
role: engineer
runner: linux-standard
harness:
  type: codex
  model: gpt-5-codex
`;

  const runFactory: RunFactoryResponse = {
    snapshotId: "snap_32_c493509",
    sourceKind: "repo",
    definitionSource,
    gitSha: definitionSource.commit,
    factory: {
      name: "shop-factory",
      schemaVersion: "0.2.0",
      description: "Pinned 32-stage factory in acme/shop.",
      foreman: "foreman",
      repositories: [{ codeForge: "github", owner: "acme", name: "shop" }],
      runners: {
        "linux-standard": {
          name: "linux-standard",
          os: "linux",
          arch: "x86_64",
          runnerHash: "sha256:shop1234",
        },
      },
      workers: {
        foreman: {
          name: "foreman",
          role: "orchestrator",
          runner: "linux-standard",
          secrets: [],
          mcpServers: {},
          skills: [],
          execution: {
            kind: "harness",
            harness: { type: "claude-code", model: "claude-sonnet-4-6" },
          },
        },
        planner: {
          name: "planner",
          role: "architect",
          runner: "linux-standard",
          secrets: [],
          mcpServers: {},
          skills: [],
          execution: {
            kind: "harness",
            harness: { type: "claude-code", model: "claude-sonnet-4-6" },
          },
        },
        builder: {
          name: "builder",
          role: "engineer",
          runner: "linux-standard",
          secrets: ["NPM_TOKEN"],
          mcpServers: {},
          skills: [{ name: "tdd", scope: "factory" }],
          execution: {
            kind: "harness",
            harness: { type: "codex", model: "gpt-5-codex" },
          },
        },
        reviewer: {
          name: "reviewer",
          role: "reviewer",
          runner: "linux-standard",
          secrets: [],
          mcpServers: {},
          skills: [],
          execution: {
            kind: "harness",
            harness: { type: "claude-code", model: "claude-sonnet-4-6" },
          },
        },
        writer: {
          name: "writer",
          role: "docs",
          runner: "linux-standard",
          secrets: [],
          mcpServers: {},
          skills: [],
          execution: {
            kind: "harness",
            harness: { type: "claude-code", model: "claude-sonnet-4-6" },
          },
        },
      },
      scorers: {},
    },
    blueprintGraph,
    files: [
      {
        path: "factory.yaml",
        category: "manifest",
        language: "yaml",
        sizeBytes: factoryYaml.length,
        content: factoryYaml,
      },
      {
        path: "stages/ui.md",
        category: "stage",
        language: "markdown",
        sizeBytes: uiStageMd.length,
        content: uiStageMd,
      },
      {
        path: "workers/builder.yaml",
        category: "worker",
        language: "yaml",
        sizeBytes: builderYaml.length,
        content: builderYaml,
      },
    ],
    filesAvailable: true,
  };

  return { detail, runFactory };
}

test("4-stage Blueprint run shows pinned Blueprint and read-only Factory files", async ({
  page,
  request,
  isMobile,
}) => {
  const res = await request.post("/api/tasks", {
    data: { prompt: "Add a database schema migration for gift cards" },
  });
  const { task } = (await res.json()) as { task: { id: string } };

  await page.goto(`/chat?id=${task.id}`);
  await page.getByRole("button", { name: "Blueprint", exact: true }).click();

  const panel = page.getByRole("complementary", { name: "Factory panel" });
  await expect(panel).toBeVisible();
  await expect(panel.getByRole("tab", { name: "Blueprint" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(panel.getByRole("tab", { name: "Factory files" })).toBeVisible();
  await expect(panel.getByText("Server factory")).toBeVisible();
  await expectNoSidewaysScroll(page);

  if (isMobile) {
    const outline = panel.getByRole("list", { name: "All stages" });
    await expect(outline).toBeVisible();
    await outline.getByRole("button", { name: /^Spec/ }).click();
    await expect(panel.getByRole("heading", { level: 3, name: "Spec" })).toBeVisible();
    await expect(panel.getByRole("button", { name: "All stages" })).toBeVisible();
  } else {
    const graph = panel.getByRole("group", { name: "Blueprint graph" });
    for (const stage of ["Triage", "Spec", "Implement", "Handoff"]) {
      await expect(graph.getByText(stage, { exact: true })).toBeVisible();
    }
    await graph.getByRole("button", { name: /^Spec/ }).click();
    await expect(panel.getByRole("heading", { level: 3, name: "Spec" })).toBeVisible();
  }

  await expect(panel.getByText("Instructions")).toBeVisible();
  await expect(panel.getByText("task-worker")).toBeVisible();
  await expect(panel.getByText("schema_signoff")).toBeVisible();
  await expect(panel.getByRole("button", { name: "Show in chat" })).toBeVisible();
  // Read-only: no save/edit controls in PR 4
  await expect(panel.getByRole("button", { name: /Edit|Save/i })).toHaveCount(0);

  await panel.getByRole("button", { name: "View in files" }).click();
  await expect(panel.getByRole("tab", { name: "Factory files" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(panel.getByText("Read-only")).toBeVisible();
  await expect(panel.getByText(/Pinned to this server's factory/)).toBeVisible();
  await expectNoSidewaysScroll(page);

  if (isMobile) {
    const select = panel.getByLabel("Factory file", { exact: true });
    await select.selectOption("factory.yaml");
  } else {
    await panel
      .getByRole("navigation", { name: "Factory files" })
      .getByRole("button", { name: "factory.yaml" })
      .click();
  }
  await expect(panel.getByRole("region", { name: "Contents of factory.yaml" })).toContainText(
    "schemaVersion:",
  );
  await expectNoSidewaysScroll(page);

  await panel.getByRole("tab", { name: "Blueprint" }).click();
  await panel.getByRole("button", { name: "Show in chat" }).click();
  const heading = page
    .getByRole("region", { name: "Messages" })
    .getByRole("heading", { name: "Spec", exact: true });
  await expect(heading).toBeInViewport();
});

test("32-stage grouped Blueprint run shows pinned repo commit, groups, send-backs, and files", async ({
  page,
  isMobile,
}) => {
  const { detail, runFactory } = build32StageFixture();
  await page.route(`**/api/v1/runs/${detail.task.id}`, (route) => route.fulfill({ json: { ...detail, run: detail.task } }));
  await page.route(`**/api/v1/runs/${detail.task.id}/factory`, (route) =>
    route.fulfill({ json: runFactory }),
  );
  await page.route("**/api/v1/runs/run_32_**", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith("/diff")) {
      return route.fulfill({
        json: {
          runId: "run_32_ui_2",
          snapshotKey: null,
          stats: { filesChanged: 0, insertions: 0, deletions: 0 },
          unifiedDiff: "",
          untrackedFiles: [],
        },
      });
    }
    if (url.pathname.endsWith("/files")) {
      return route.fulfill({ json: { runId: "run_32_ui_2", snapshotKey: null, files: [] } });
    }
    const run = detail.runs.find((r) => url.pathname.endsWith(`/${r.id}`)) ?? detail.runs.at(-1)!;
    return route.fulfill({
      json: { run, messages: [], eventsCount: 0, scores: [], children: [], mailbox: [] },
    });
  });

  await page.goto(`/chat?id=${detail.task.id}`);
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Add saved carts");

  await page.getByRole("button", { name: "Blueprint", exact: true }).click();
  const panel = page.getByRole("complementary", { name: "Factory panel" });
  await expect(panel).toBeVisible();
  await expect(panel.getByText("acme/shop")).toBeVisible();
  await expect(panel.getByText("main @ c493509")).toBeVisible();
  await expectNoSidewaysScroll(page);

  if (isMobile) {
    await expect(panel.getByText("32 stages")).toBeVisible();
    const outline = panel.getByRole("list", { name: "All stages" });
    // Active nested group Build -> Frontend starts expanded while Release starts collapsed
    await expect(outline.getByRole("button", { name: /^UI/ })).toBeVisible();
    await expect(outline.getByRole("button", { name: /^Release/ })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    await outline.getByRole("button", { name: /^Release/ }).click();
    await expect(outline.getByRole("button", { name: /^Publish/ })).toBeVisible();

    await outline.getByRole("button", { name: /^UI/ }).click();
    await expect(panel.getByText("Build › Frontend")).toBeVisible();
    await expect(panel.getByRole("heading", { level: 3, name: "UI" })).toBeVisible();
    await expect(panel.getByText("Sent back by Design check")).toBeVisible();
    await expect(panel.getByText("stages/ui.md")).toBeVisible();
    await expectNoSidewaysScroll(page);
  } else {
    const graph = panel.getByRole("group", { name: "Blueprint graph" });
    await expect(graph).toBeVisible();
    await expect(graph.getByText("Build", { exact: true })).toBeVisible();
    await expect(graph.getByText("Frontend", { exact: true })).toBeVisible();
    await expect(graph.getByText("Can be sent back")).toBeVisible();
    await expect(graph.getByText("Was sent back")).toBeVisible();

    // Active stage "UI" is pre-selected in the right-hand inspector
    await expect(panel.getByText("Build › Frontend")).toBeVisible();
    await expect(panel.getByRole("heading", { level: 3, name: "UI" })).toBeVisible();
    await expect(panel.getByText("Sent back by Design check")).toBeVisible();
    await expect(panel.getByText("which can send it back here")).toBeVisible();
    await expect(panel.getByText("stages/ui.md")).toBeVisible();
    await expectNoSidewaysScroll(page);
  }

  // Jump from stage inspector directly into its prompt file in Factory files
  await panel.getByRole("button", { name: "View in files" }).click();
  await expect(panel.getByRole("region", { name: "Contents of stages/ui.md" })).toContainText(
    "Build the cart views for desktop and phone.",
  );
  await expect(panel.getByText("Pinned to acme/shop (main at c493509)")).toBeVisible();
  await expectNoSidewaysScroll(page);

  // Switch to another pinned file
  if (isMobile) {
    await panel.getByLabel("Factory file", { exact: true }).selectOption("workers/builder.yaml");
  } else {
    await panel
      .getByRole("navigation", { name: "Factory files" })
      .getByRole("button", { name: "workers/builder.yaml" })
      .click();
  }
  await expect(panel.getByRole("region", { name: "Contents of workers/builder.yaml" })).toContainText(
    "gpt-5-codex",
  );
  await expectNoSidewaysScroll(page);
});

test("standalone run opens pinned Factory files and Blueprint", async ({ page, request }) => {
  const res = await request.post("/api/v1/runs", { data: { prompt: "Inspect pinned factory" } });
  const { run } = (await res.json()) as { run: { id: string } };

  await page.goto(`/chat?id=${run.id}`);
  await page.getByRole("button", { name: "Factory", exact: true }).click();

  const panel = page.getByRole("complementary", { name: "Factory panel" });
  await expect(panel).toBeVisible();
  // Standalone runs open directly on Factory files
  await expect(panel.getByRole("tab", { name: "Factory files" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(panel.getByRole("region", { name: "Contents of factory.yaml" })).toContainText(
    "acme-engineering",
  );
  await expectNoSidewaysScroll(page);

  // Switching to Blueprint still shows the factory's Blueprint read-only
  await panel.getByRole("tab", { name: "Blueprint" }).click();
  await expect(panel.getByRole("tab", { name: "Blueprint" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expectNoSidewaysScroll(page);
});

test("edit repo factory files, preview diff, reject invalid edits, and open a PR while keeping the run pinned", async ({
  page,
  isMobile,
}) => {
  const { detail, runFactory } = build32StageFixture();
  const editableFactory = {
    ...runFactory,
    edit: { canEdit: true, editRevision: "0", openPrs: [] },
  };

  await page.route(`**/api/v1/runs/${detail.task.id}`, (route) => route.fulfill({ json: { ...detail, run: detail.task } }));
  await page.route(`**/api/v1/runs/${detail.task.id}/factory`, (route) =>
    route.fulfill({ json: editableFactory }),
  );
  await page.route(`**/api/v1/runs/${detail.task.id}/factory/validate`, async (route) => {
    const body = route.request().postDataJSON() as { edits: Record<string, string> };
    const yaml = body.edits["factory.yaml"] ?? "";
    if (yaml.includes("evil.example.com")) {
      return route.fulfill({
        json: {
          ok: false,
          problems: ['The host "evil.example.com" isn\'t on this server\'s list.'],
          notices: [],
        },
      });
    }
    return route.fulfill({ json: { ok: true, problems: [], notices: [] } });
  });
  let submittedPrBody: Record<string, unknown> | null = null;
  await page.route(`**/api/v1/runs/${detail.task.id}/factory/pr`, async (route) => {
    submittedPrBody = route.request().postDataJSON() as Record<string, unknown>;
    return route.fulfill({
      status: 201,
      json: {
        ok: true,
        pr: { number: 42, url: "https://github.com/acme/shop/pull/42", state: "open" },
        branch: "deepfactory/factory-edit-c493509-1234abcd",
        baseBranch: "main",
        baseCommit: "d9876543210fedcba9876543210fedcba9876543",
        pinnedCommit: detail.task.definitionSource!.commit,
        rebasedFrom: detail.task.definitionSource!.commit,
        changedFiles: ["factory.yaml"],
        notices: [],
        editRevision: "1",
      },
    });
  });
  await page.route("**/api/v1/runs/run_32_**", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith("/diff")) {
      return route.fulfill({
        json: {
          runId: "run_32_ui_2",
          snapshotKey: null,
          stats: { filesChanged: 0, insertions: 0, deletions: 0 },
          unifiedDiff: "",
          untrackedFiles: [],
        },
      });
    }
    if (url.pathname.endsWith("/files")) {
      return route.fulfill({ json: { runId: "run_32_ui_2", snapshotKey: null, files: [] } });
    }
    const run = detail.runs.find((r) => url.pathname.endsWith(`/${r.id}`)) ?? detail.runs.at(-1)!;
    return route.fulfill({
      json: { run, messages: [], eventsCount: 0, scores: [], children: [], mailbox: [] },
    });
  });

  await page.goto(`/chat?id=${detail.task.id}`);
  await page.getByRole("button", { name: "Blueprint", exact: true }).click();
  const panel = page.getByRole("complementary", { name: "Factory panel" });
  await panel.getByRole("tab", { name: "Factory files" }).click();

  // Select factory.yaml and enter Edit mode
  if (isMobile) {
    await panel.getByLabel("Factory file", { exact: true }).selectOption("factory.yaml");
  } else {
    await panel
      .getByRole("navigation", { name: "Factory files" })
      .getByRole("button", { name: /factory\.yaml/ })
      .click();
  }
  await panel.getByRole("button", { name: "Edit", exact: true }).click();
  const editor = panel.getByRole("textbox", { name: "Edit factory.yaml" });
  await expect(editor).toBeVisible();
  await expect(
    panel.getByText(
      "This run keeps the version it started with. New runs use your change once the PR is merged.",
    ),
  ).toBeVisible();

  const originalYaml = await editor.inputValue();
  const openPrButton = panel.getByRole("button", { name: "Open a PR in shop" });

  // 1. Invalid edit -> blocked by server validation
  await editor.fill(`${originalYaml}\nnetworkPolicy:\n  allowedHosts: [evil.example.com]\n`);
  await expect(panel.getByText("Can't open a PR yet")).toBeVisible();
  await expect(panel.getByText('The host "evil.example.com" isn\'t on this server\'s list.')).toBeVisible();
  await expect(openPrButton).toBeDisabled();
  await expectNoSidewaysScroll(page);

  // 2. Valid edit -> green status + inline diff preview
  const validYaml = `${originalYaml}\ndescription: Storefront factory with 360px phone check\n`;
  await editor.fill(validYaml);
  await expect(panel.getByText("Valid, and within this server's limits")).toBeVisible();
  await expect(openPrButton).toBeEnabled();

  await panel.getByRole("button", { name: "Diff", exact: true }).click();
  const diffRegion = panel.getByRole("region", { name: "Diff of factory.yaml" });
  await expect(diffRegion).toBeVisible();
  await expect(diffRegion).toContainText("Storefront factory with 360px phone check");
  await expectNoSidewaysScroll(page);

  // 3. Open PR -> shows PR link, rebased notice, and pinned commit stays untouched
  await openPrButton.click();
  await expect(panel.getByText("Opened PR #42 in acme/shop")).toBeVisible();
  await expect(panel.getByRole("link", { name: /Open PR #42/ })).toHaveAttribute(
    "href",
    "https://github.com/acme/shop/pull/42",
  );
  await expect(panel.getByText(/rebased cleanly onto latest/i)).toBeVisible();
  expect(submittedPrBody).toMatchObject({
    baseCommit: detail.task.definitionSource!.commit,
    expectedEditRevision: "0",
    edits: { "factory.yaml": validYaml },
  });
  // Header badge stays pinned to the original run commit
  await expect(panel.getByText("main @ c493509")).toBeVisible();
  await expectNoSidewaysScroll(page);
});

test("handles concurrent edit conflict, main merge conflict reload, and token permission errors", async ({
  page,
  isMobile,
  consoleErrors,
}) => {
  const { detail, runFactory } = build32StageFixture();
  const editableFactory = {
    ...runFactory,
    edit: { canEdit: true, editRevision: "0", openPrs: [] },
  };
  let prScenario: "concurrent" | "merge_conflict" | "permission_denied" | "ok" = "concurrent";
  const latestMainCommit = "f111222333444555666777888999000aaabbbccc";
  const latestMainYaml = `${runFactory.files[0]!.content}\n# Updated on main\n`;

  await page.route(`**/api/v1/runs/${detail.task.id}`, (route) => route.fulfill({ json: { ...detail, run: detail.task } }));
  await page.route(`**/api/v1/runs/${detail.task.id}/factory`, (route) =>
    route.fulfill({ json: editableFactory }),
  );
  await page.route(`**/api/v1/runs/${detail.task.id}/factory/validate`, (route) =>
    route.fulfill({ json: { ok: true, problems: [], notices: [] } }),
  );
  await page.route(`**/api/v1/runs/${detail.task.id}/factory/pr`, async (route) => {
    const body = route.request().postDataJSON() as { allowConcurrentPr?: boolean };
    if (prScenario === "concurrent" && !body.allowConcurrentPr) {
      return route.fulfill({
        status: 409,
        json: {
          ok: false,
          code: "concurrent_edit",
          error: "alice just opened PR #17 editing factory.yaml from this commit.",
          latestCommit: detail.task.definitionSource!.commit,
          branch: "main",
          editRevision: "1",
          existingPr: {
            number: 17,
            url: "https://github.com/acme/shop/pull/17",
            state: "open",
            branch: "deepfactory/factory-edit-c493509-alice",
            baseBranch: "main",
            baseCommit: detail.task.definitionSource!.commit,
            changedFiles: ["factory.yaml"],
            author: "alice",
            createdAt: "2026-12-25T10:00:00.000Z",
          },
        },
      });
    }
    if (prScenario === "merge_conflict") {
      return route.fulfill({
        status: 409,
        json: {
          ok: false,
          code: "merge_conflict",
          error:
            "main moved to f111222 and conflicts with your edits in factory.yaml. Load the latest files from main to resolve.",
          latestCommit: latestMainCommit,
          branch: "main",
          editRevision: "2",
          conflictingFiles: [
            {
              path: "factory.yaml",
              reason: "content_conflict",
              baseContent: runFactory.files[0]!.content,
              currentContent: latestMainYaml,
              yoursContent: "edited",
            },
          ],
          latestFiles: runFactory.files.map((f) =>
            f.path === "factory.yaml" ? { ...f, content: latestMainYaml } : f,
          ),
        },
      });
    }
    if (prScenario === "permission_denied") {
      return route.fulfill({
        status: 403,
        json: {
          ok: false,
          code: "permission_denied",
          error:
            'Couldn\'t push to acme/shop. This server\'s GitHub token lacks push permission (needs "Contents: Read and write" and "Pull requests: Read and write" on this repository).',
        },
      });
    }
    return route.fulfill({
      status: 201,
      json: {
        ok: true,
        pr: { number: 18, url: "https://github.com/acme/shop/pull/18", state: "open" },
        branch: "deepfactory/factory-edit-c493509-separate",
        baseBranch: "main",
        baseCommit: detail.task.definitionSource!.commit,
        pinnedCommit: detail.task.definitionSource!.commit,
        changedFiles: ["factory.yaml"],
        notices: [],
        editRevision: "2",
      },
    });
  });
  await page.route("**/api/v1/runs/run_32_**", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith("/diff")) {
      return route.fulfill({
        json: {
          runId: "run_32_ui_2",
          snapshotKey: null,
          stats: { filesChanged: 0, insertions: 0, deletions: 0 },
          unifiedDiff: "",
          untrackedFiles: [],
        },
      });
    }
    if (url.pathname.endsWith("/files")) {
      return route.fulfill({ json: { runId: "run_32_ui_2", snapshotKey: null, files: [] } });
    }
    const run = detail.runs.find((r) => url.pathname.endsWith(`/${r.id}`)) ?? detail.runs.at(-1)!;
    return route.fulfill({
      json: { run, messages: [], eventsCount: 0, scores: [], children: [], mailbox: [] },
    });
  });

  await page.goto(`/chat?id=${detail.task.id}`);
  await page.getByRole("button", { name: "Blueprint", exact: true }).click();
  const panel = page.getByRole("complementary", { name: "Factory panel" });
  await panel.getByRole("tab", { name: "Factory files" }).click();

  if (isMobile) {
    await panel.getByLabel("Factory file", { exact: true }).selectOption("factory.yaml");
  } else {
    await panel
      .getByRole("navigation", { name: "Factory files" })
      .getByRole("button", { name: /factory\.yaml/ })
      .click();
  }
  await panel.getByRole("button", { name: "Edit", exact: true }).click();
  const editor = panel.getByRole("textbox", { name: "Edit factory.yaml" });
  const original = await editor.inputValue();
  await editor.fill(`${original}\n# Bob's concurrent edit\n`);
  await expect(panel.getByText("Valid, and within this server's limits")).toBeVisible();

  // 1. Concurrent edit conflict -> shows PR #17 link & allows opening a separate PR
  await panel.getByRole("button", { name: "Open a PR in shop" }).click();
  await expect(
    panel.getByText("Someone else just opened a pull request for this factory"),
  ).toBeVisible();
  await expect(panel.getByRole("link", { name: /Open PR #17/ })).toHaveAttribute(
    "href",
    "https://github.com/acme/shop/pull/17",
  );
  await expectNoSidewaysScroll(page);

  await panel.getByRole("button", { name: "Open a separate PR anyway" }).click();
  await expect(panel.getByText("Opened PR #18 in acme/shop")).toBeVisible();

  // 2. Main moved with merge conflict -> offers "Load latest from main"
  prScenario = "merge_conflict";
  await editor.fill(`${original}\n# Conflicting edit\n`);
  await expect(panel.getByText("Valid, and within this server's limits")).toBeVisible();
  await panel.getByRole("button", { name: "Open a PR in shop" }).click();
  await expect(panel.getByText("main changed since this run started")).toBeVisible();
  await panel.getByRole("button", { name: "Load latest from main" }).click();
  await expect(editor).toHaveValue(latestMainYaml);
  await expect(panel.getByText(/Editing from main at f111222/)).toBeVisible();
  await expectNoSidewaysScroll(page);

  // 3. Token lacks push permission -> actionable error shown
  prScenario = "permission_denied";
  await editor.fill(`${latestMainYaml}\n# Edit with read-only token\n`);
  await expect(panel.getByText("Valid, and within this server's limits")).toBeVisible();
  await panel.getByRole("button", { name: "Open a PR in shop" }).click();
  await expect(panel.getByText(/lacks push permission/i)).toBeVisible();
  await expect(panel.getByText(/Contents: Read and write/)).toBeVisible();
  await expectNoSidewaysScroll(page);
  expect(
    consoleErrors.filter((text) => !text.includes("409") && !text.includes("403")),
  ).toEqual([]);
  consoleErrors.length = 0;
});

test("viewer account stays read-only on a repo-backed run", async ({ page }) => {
  const { detail, runFactory } = build32StageFixture();
  await page.route("**/api/auth/me", (route) =>
    route.fulfill({
      json: { authenticated: true, user: "vera", role: "viewer", authEnabled: true },
    }),
  );
  await page.route(`**/api/v1/runs/${detail.task.id}`, (route) => route.fulfill({ json: { ...detail, run: detail.task } }));
  await page.route(`**/api/v1/runs/${detail.task.id}/factory`, (route) =>
    route.fulfill({
      json: {
        ...runFactory,
        edit: { canEdit: false, reason: "Your account has read-only access to this factory." },
      },
    }),
  );
  await page.route("**/api/v1/runs/run_32_**", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith("/diff")) {
      return route.fulfill({
        json: {
          runId: "run_32_ui_2",
          snapshotKey: null,
          stats: { filesChanged: 0, insertions: 0, deletions: 0 },
          unifiedDiff: "",
          untrackedFiles: [],
        },
      });
    }
    if (url.pathname.endsWith("/files")) {
      return route.fulfill({ json: { runId: "run_32_ui_2", snapshotKey: null, files: [] } });
    }
    const run = detail.runs.find((r) => url.pathname.endsWith(`/${r.id}`)) ?? detail.runs.at(-1)!;
    return route.fulfill({
      json: { run, messages: [], eventsCount: 0, scores: [], children: [], mailbox: [] },
    });
  });

  await page.goto(`/chat?id=${detail.task.id}`);
  await page.getByRole("button", { name: "Blueprint", exact: true }).click();
  const panel = page.getByRole("complementary", { name: "Factory panel" });
  await panel.getByRole("tab", { name: "Factory files" }).click();
  await expect(panel.getByText("Read-only", { exact: true })).toBeVisible();
  await expect(panel.getByText(/Your account has read-only access to this factory\./)).toBeVisible();
  await expect(panel.getByRole("button", { name: "Edit", exact: true })).toHaveCount(0);
  await expectNoSidewaysScroll(page);
});
