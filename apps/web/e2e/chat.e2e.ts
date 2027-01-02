import type { APIRequestContext, Locator } from "@playwright/test";
import { getSampleRunDetail } from "../src/lib/sample-data";
import {
  expect,
  launchControl,
  expectNoSidewaysScroll,
  openHomeDrawer,
  type Page,
  signIn,
  test,
  useSampleData,
} from "./fixtures";
import { AUTH_URL, OPERATOR_KEY, SCRIPTED_URL, SHARED_FACTORY_ID, VIEWER_KEY } from "./servers";

const messageBox = (page: Page) => page.getByRole("form", { name: "Message" }).getByRole("textbox");
async function openSessions(page: Page, isMobile: boolean) {
  if (isMobile) await page.getByRole("button", { name: /^Sessions/ }).click();
  return page.getByRole("navigation", { name: "Workflow sessions" });
}

async function expectChildLink(page: Page, transcript: Locator, href: string) {
  const simple = await page.locator('[data-workspace-view="simple"]').isVisible();
  if (simple) await page.getByRole("button", { name: "Details", exact: true }).click();
  const context = simple ? page.getByRole("region", { name: "Details", exact: true }) : transcript;
  await expect(context.getByRole("link", { name: /Open full child run/ })).toHaveAttribute("href", href);
  if (simple) await page.keyboard.press("Escape");
}

const messages = (page: Page) => page.getByRole("region", { name: "Messages" });
const status = (page: Page) => messages(page).getByRole("status");
const changesPanel = (page: Page) => page.getByRole("complementary", { name: "Changes panel" });
const failure = (page: Page) => page.getByRole("region", { name: "Failure" });

async function startRun(request: APIRequestContext, prompt: string): Promise<string> {
  const response = await request.post("/api/v1/runs", { data: { prompt } });
  return ((await response.json()) as { run: { id: string } }).run.id;
}

/** Starts a Blueprint. A schema change makes the sample factory stop for approval. */
async function startTask(
  request: APIRequestContext,
  prompt: string,
  headers = {},
  factoryId?: string,
) {
  const response = await request.post("/api/tasks", {
    data: { prompt, ...(factoryId ? { factoryId } : {}) },
    headers,
  });
  return (await response.json()) as { task: { id: string }; openGate?: { id: string } };
}

/** Scrolls with the wheel, because a script can also move content that a person can't reach. */
async function wheelTo(page: Page, over: Locator, target: Locator) {
  const box = (await over.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await expect(async () => {
    await page.mouse.wheel(0, 20_000);
    await expect(target).toBeInViewport({ timeout: 250 });
  }).toPass({ timeout: 5_000 });
}

test.describe("sample data", () => {
  test.beforeEach(({ page }) => useSampleData(page));

  const STATES = [
    { id: "task_01j9spec_checkout", status: "Waiting for your approval", box: "Or say what to change" },
    { id: "task_01j9run_egress", status: "Working", box: "Send a follow-up" },
    { id: "run_01j9cloud_005", status: "Waiting to start", box: "Send a follow-up" },
    { id: "run_01j9cloud_004", status: "The run failed", box: "Tell the agent what to do" },
    { id: "run_01j9cloud_000", status: "The PR is ready", box: "Ask for a change" },
    { id: "task_01j9done_oauth", status: "The PR is ready", box: "Start a new run to continue" },
    { id: "run_01j9child_003", status: "Finished", box: "Ask for a change" },
  ];
  for (const { id, status: label, box } of STATES) {
    test(`${id} shows "${label}"`, async ({ page }) => {
      await page.goto(`/chat?id=${id}`);
      await expect(status(page)).toHaveText(label);
      await expect(messageBox(page)).toHaveAttribute("placeholder", box);
      await expect(messageBox(page)).toBeInViewport();
      await expect(page.getByRole("button", { name: "Terminal" })).toHaveCount(0);
      await expectNoSidewaysScroll(page);
    });
  }

  test("a step's run ID opens its whole task, with that step under Details", async ({ page }) => {
    await page.goto("/chat?id=run_01j9cloud_001");
    await expect(page.getByRole("heading", { level: 1 })).toContainText("Migrate storefront OAuth");
    await page.getByRole("button", { name: "Details" }).click();
    const details = page.getByRole("complementary", { name: "Details panel" });
    await expect(details.getByLabel("Step")).toHaveValue("run_01j9cloud_001");
    await expect(details.getByText("23,800 uncached in, 41,000 cached in, 11,200 out")).toBeVisible();
    await expect(details.getByText("$0.342", { exact: true })).toBeVisible();
    await details.getByLabel("Step").selectOption("run_01j9oauth_spec");
    await expect(details.getByText("run_01j9oauth_spec", { exact: true })).toBeVisible();
    await expectNoSidewaysScroll(page);
  });

  test("a sub-agent's chat links back to the run that started it", async ({ page }) => {
    await page.goto("/chat?id=run_01j9child_003");
    await messages(page).getByRole("link", { name: "Open it" }).click();
    await page.waitForURL("**/chat?id=run_01j9cloud_002");
    await expect(page.getByRole("heading", { level: 1 })).toContainText("Enforce EgressProxy");
  });

  test("a long diff scrolls to the last file", async ({ page }) => {
    await page.goto("/chat?id=run_01j9cloud_002");
    await page.getByRole("button", { name: /^Changes/ }).click();
    const files = changesPanel(page).getByRole("listitem");
    await expect(files.last()).not.toBeInViewport();
    await wheelTo(page, changesPanel(page), files.last());
    await expect(changesPanel(page).getByRole("heading", { name: "Changes" })).toBeInViewport();
    await expectNoSidewaysScroll(page);
  });

  test("the panel opens and closes from the keyboard", async ({ page, isMobile }) => {
    await page.goto("/chat?id=task_01j9done_oauth");
    const review = page.getByRole("button", { name: "Review changes" });
    await review.focus();
    await page.keyboard.press("Enter");
    await expect(changesPanel(page)).toBeFocused();
    // The panel covers the button, so closing it has to show the button before focusing it.
    if (isMobile) await expect(page.getByText("Hide changes")).toBeHidden();
    await page.keyboard.press("Escape");
    await expect(changesPanel(page)).toBeHidden();
    await expect(review).toBeFocused();
  });

  test("All stages lists every stage, and picking one shows it in the chat", async ({
    page,
    isMobile,
  }) => {
    await page.goto("/chat?id=task_01j9run_egress");
    const opener = page.getByRole("button", { name: "All stages" });
    await opener.click();
    const panel = page.getByRole("complementary", { name: "Stages panel" });
    const stages = panel.getByRole("list", { name: "All stages" }).getByRole("listitem");
    await expect(stages).toHaveText([/^Triage done/, /^Spec done/, /^Implement/, /^Handoff/]);
    await expect(stages.nth(2)).toHaveAttribute("aria-current", "step");
    await expectNoSidewaysScroll(page);

    await stages.nth(1).getByRole("button").click();
    const heading = messages(page).getByRole("heading", { name: "Spec", exact: true });
    await expect(heading).toBeFocused();
    await expect(heading).toBeInViewport();
    // Only the conversation scrolls: the header and message box stay put.
    await expect(page.getByRole("heading", { level: 1 })).toBeInViewport();
    expect(await page.locator("main").evaluate((main) => main.scrollTop)).toBe(0);
    await expect(panel).toBeVisible({ visible: !isMobile });
    if (isMobile) await opener.click();
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
    await expect(opener).toBeFocused();
  });

  test("the graph fills the chat, and picking a stage lets you inspect it or jump back to chat", async ({
    page,
    isMobile,
  }) => {
    await page.goto("/chat?id=task_01j9run_egress");
    const opener = page.getByRole("button", { name: "All stages" });
    await opener.click();
    const openGraph = page.getByRole("button", { name: "Open graph" });
    if (isMobile) {
      // A phone has the list of stages instead.
      await expect(page.getByRole("list", { name: "All stages" })).toBeVisible();
      await expect(openGraph).toHaveCount(0);
      return;
    }
    // Short enough that the chat has to scroll to reach the first stage.
    await page.setViewportSize({ width: 1280, height: 420 });
    await openGraph.click();
    const graph = page.getByRole("group", { name: "Blueprint graph" });
    for (const name of ["Triage", "Spec", "Implement", "Handoff"]) {
      await expect(graph.getByText(name, { exact: true })).toBeInViewport();
    }
    await expect(messageBox(page)).toBeHidden();

    // Even a stage that hasn't run yet can be inspected (without "Show in chat").
    await graph.getByRole("button", { name: /^Handoff/ }).click();
    await expect(page.getByRole("heading", { level: 3, name: "Handoff" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Show in chat" })).toHaveCount(0);

    // Selecting a stage that ran shows "Show in chat", which jumps back to that stage.
    await graph.getByRole("button", { name: "Triage done" }).click();
    await expect(page.getByRole("heading", { level: 3, name: "Triage" })).toBeVisible();
    await page.getByRole("button", { name: "Show in chat" }).click();
    const heading = messages(page).getByRole("heading", { name: "Triage", exact: true });
    await expect(heading).toBeFocused();
    await expect(heading).toBeInViewport();
    await expect(page.getByRole("complementary", { name: "Stages panel" })).toBeVisible();

    await openGraph.click();
    await page.keyboard.press("Escape");
    await expect(graph).toBeHidden();
    await expect(opener).toBeFocused();
    await expect(heading).toBeInViewport();
  });

  test("the sub-agent count opens them under Details", async ({ page }) => {
    await page.goto("/chat?id=task_01j9run_egress");
    await page.getByRole("button", { name: /sub-agents? / }).click();
    await expect(page.getByRole("complementary", { name: "Details panel" })).toBeVisible();
  });

  test("an inline subagent opens its chat interface in a modal, not in Details", async ({ page }) => {
    await page.goto("/chat?id=run_01j9cloud_002");
    const card = page.getByRole("button", { name: /Inline subagent, shared workspace/ });
    await expect(card).toHaveAttribute("aria-haspopup", "dialog");
    await expect(page.getByText("Added 3 cases for IPv6, CONNECT denial and query-string redaction; all pass.").first()).toBeVisible();
    await card.click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText("Add IPv6 and CONNECT denial cases to the egress audit test helper", { exact: false })).toBeVisible();
    await expect(dialog.getByText("egress-audit.test.ts").first()).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await page.getByRole("button", { name: "Details" }).click();
    await expect(page.getByText("Inline subagents (shared sandbox)")).toHaveCount(0);
  });

  test("sessions, timeline and map share a conversation, with a draft back in Main chat", async ({
    page,
    isMobile,
  }) => {
    await page.goto("/chat?id=run_01j9cloud_000");
    await messageBox(page).fill("Keep the API stable.");
    const sessions = await openSessions(page, isMobile);
    await sessions.getByRole("link", { name: /Apply guardrail fix/ }).click();
    await expect(page).toHaveURL(/job=wfj_01j9wf&step=wfs_01j9wf_2/);
    const transcript = page.getByTestId("workflow-transcript");
    await expect(transcript).toContainText("Apply conflict");
    await expect(transcript.getByRole("heading", { name: /^Main agent/ })).toBeVisible();
    await expect(transcript.getByRole("heading", { name: /^implementer/ })).toBeVisible();
    await expect(transcript.getByText("You said")).toHaveCount(0);
    await page.getByRole("button", { name: "2 handoffs" }).click();
    await expect(sessions).toContainText("Confirmed F-1");
    await sessions.getByRole("link", { name: /Verify finding F-1/ }).click();
    await expect(transcript).toContainText("Confirmed F-1 with a failing test.");
    await page.getByRole("button", { name: "Workflow map" }).click();
    const map = page.getByRole("dialog", { name: "Workflow map" });
    await expect(map.getByRole("button", { name: /Verify finding F-1/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await map.getByRole("button", { name: /Apply guardrail fix/ }).click();
    await expect(map).toBeHidden();
    await page.getByRole("button", { name: "Draft follow-up" }).click();
    await expect(messageBox(page)).toHaveValue(/^Keep the API stable\.[\s\S]*Apply guardrail fix/);
    await expect(messageBox(page)).toBeFocused();
    await page.goBack();
    await expect(transcript).toContainText("Apply conflict");
    await page.reload();
    await expect(transcript).toContainText("Apply conflict");
    await expectNoSidewaysScroll(page);
  });

  test("Blueprint sessions keep approvals, drafts, and the selected conversation across navigation", async ({
    page,
    isMobile,
  }) => {
    await page.goto("/chat?id=task_01j9spec_checkout");
    await messageBox(page).fill("Review the full task");
    const sessions = await openSessions(page, isMobile);
    await expect(sessions.getByRole("link", { name: /Overview/ })).toHaveAttribute(
      "aria-current",
      "page",
    );
    await expect(sessions.getByRole("link", { name: /Factory Foreman/ })).toBeVisible();
    await sessions.getByRole("button", { name: "Find a session" }).click();
    await sessions.getByRole("textbox", { name: "Search sessions" }).fill("spec");
    await expect(sessions.getByRole("link")).toHaveCount(1);
    await sessions.getByRole("link", { name: /task-worker/ }).click();
    await expect(page).toHaveURL(/session=sess-sample-task_01j9spec_checkout-task-worker/);
    await expect(messageBox(page)).toHaveValue("");
    await expect(page.getByRole("button", { name: "Approve", exact: true })).toBeVisible();
    await messageBox(page).fill("Revise the schema");
    await page.getByRole("button", { name: "Timeline" }).click();
    await expect(sessions.getByRole("link", { name: /task-worker/ })).toHaveAttribute(
      "aria-current",
      "page",
    );
    if (isMobile) await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Workflow map" }).click();
    const map = page.getByRole("dialog", { name: "Workflow map" });
    await expect(map.getByRole("button", { name: /task-worker/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await map.getByRole("button", { name: /Overview/ }).click();
    await expect(messageBox(page)).toHaveValue("Review the full task");
    await page.goBack();
    await expect(messageBox(page)).toHaveValue("Revise the schema");
    await page.reload();
    await expect(page.getByRole("button", { name: "Approve", exact: true })).toBeVisible();
    await expectNoSidewaysScroll(page);
  });

  test("a root run shows its dynamic workflow map, workers, phases, steps, child transcripts and links", async ({
    page,
    isMobile,
  }) => {
    await page.goto("/chat?id=run_01j9cloud_000");
    const workflow = page.getByRole("region", { name: "Dynamic workflow" });
    await expect(workflow).toHaveCount(0);
    const sessions = await openSessions(page, isMobile);
    const main = sessions.getByRole("link", { name: /Main chat/ });
    await expect(main).toHaveAttribute("aria-current", "page");
    await expect(main).toContainText("Default");
    await expect(sessions.getByRole("link", { name: /Review auth guardrails/ })).toBeVisible();
    if (isMobile) await page.keyboard.press("Escape");

    await page.getByRole("button", { name: "Workflow map" }).click();
    const graph = page.getByRole("dialog", { name: "Workflow map" });
    const reviewNode = graph.getByTestId("workflow-graph-node-review");
    await expect(reviewNode).toHaveAttribute("data-status", "succeeded");
    await expect(reviewNode).toContainText("Review auth guardrails");
    const rootNode = graph.getByTestId("workflow-graph-node-__root__");
    await expect(rootNode).toContainText("Default");
    await expect(rootNode).toHaveAttribute("data-status", "succeeded");
    await expect(graph.getByTestId("workflow-graph-node-apply")).toContainText("Apply guardrail fix");
    if (!isMobile) await expect(graph.getByText("Used", { exact: true })).toBeVisible();

    await graph.getByRole("button", { name: /Review auth guardrails/ }).click();
    const transcript = page.getByRole("region", {
      name: "Workflow transcript: Review auth guardrails",
    });
    await expect(transcript).toBeVisible();
    await expect(transcript).toContainText("Review packages/core/src/auth-guardrails.ts");
    await expect(transcript).toContainText(
      "Reviewed auth guardrails and found one medium-severity issue.",
    );
    await expect(transcript.getByText("Structured final result (JSON)")).toBeVisible();
    await expectChildLink(page, transcript, "/chat?id=run_01j9wf_child_001");
    await expect(messageBox(page)).toHaveCount(0);
    await expect(page.getByText("Read-only session")).toBeVisible();
    await expectNoSidewaysScroll(page);
    await openSessions(page, isMobile);
    await expect(sessions.getByRole("link", { name: /Review auth guardrails/ })).toHaveAttribute(
      "aria-current",
      "page",
    );
    await main.click();
    await expect(transcript).toHaveCount(0);
    await expect(messageBox(page)).toBeVisible();

    const details = page.getByRole("button", { name: "Details", exact: true });
    await details.click();
    await page.getByText("Workflow details", { exact: true }).click();
    await expect(workflow.getByText("Plan revision 1")).toBeVisible();
    await expect(workflow.getByText("Completed", { exact: true })).toBeVisible();
    await expect(workflow.getByText("4,600 in, 720 out")).toBeVisible();
    await expect(workflow.getByText("$0.01", { exact: true })).toBeVisible();
    const steps = workflow.getByRole("list", { name: "Workflow steps" }).getByRole("listitem");
    await steps
      .nth(1)
      .getByRole("button", { name: /Show transcript for step 2/ })
      .click();
    await expect(
      page.getByRole("region", { name: "Workflow transcript: Verify finding F-1" }),
    ).toContainText("Confirmed F-1 with a failing test.");
    await details.click();
    await page.getByText("Workflow details", { exact: true }).click();
    const workers = workflow.getByRole("region", { name: "Workers" });
    await expect(workers.getByRole("listitem")).toHaveCount(3);
    for (const label of ["Reviewer", "Verifier", "Implementer"]) {
      await expect(workers.getByText(label, { exact: true })).toBeVisible();
    }
    await expect(workers.getByText("Applies changes to root PR")).toBeVisible();
    await expect(workers.getByText("Read-only").first()).toBeVisible();
    await workers.getByText("System prompt").first().click();
    await expect(
      workers.getByText(
        "Review the diff carefully and report only concrete, reproducible findings. Return JSON matching the provided schema.",
      ),
    ).toBeVisible();

    const phases = workflow.getByRole("region", { name: "Phases and logs" });
    await expect(phases.getByText("Fan-out review")).toBeVisible();
    await expect(phases.getByText("Dispatching 2 read-only reviewers in parallel.")).toBeVisible();
    await expect(phases.getByText("Apply confirmed fix")).toBeVisible();

    const stepCards = workflow.getByRole("list", { name: "Workflow steps" }).getByRole("listitem");
    await expect(stepCards).toHaveCount(3);
    await expect(stepCards.nth(0)).toHaveAttribute("data-ordinal", "0");
    await expect(stepCards.nth(1)).toHaveAttribute("data-ordinal", "1");
    await expect(stepCards.nth(2)).toHaveAttribute("data-ordinal", "2");
    await expect(stepCards.nth(0)).toContainText("Review auth guardrails");
    await expect(stepCards.nth(0)).toContainText("Structured result (JSON)");
    await expect(stepCards.nth(0)).toContainText('"verdict": "approve_with_findings"');
    await expect(stepCards.nth(1)).toContainText(
      "Confirmed F-1: a malformed bearer token skips the rate-limit check.",
    );
    await expect(stepCards.nth(2)).toContainText(
      "Apply conflict: packages/core/src/auth-guardrails.ts",
    );
    await expect(stepCards.nth(2)).toContainText("Applies changes to the root workspace");

    const childLink = stepCards.nth(0).getByRole("link", { name: "run_01j9wf_child_001" });
    await expect(childLink).toHaveAttribute("href", "/chat?id=run_01j9wf_child_001");
    await childLink.click();
    await page.waitForURL("**/chat?id=run_01j9wf_child_001");
    await expect(page.getByRole("heading", { level: 1 })).toContainText(
      "Review auth guardrails and report structured findings",
    );
    await page.goBack();
    await expect(page.getByTestId("workflow-transcript")).toContainText("Confirmed F-1");
    await details.click();
    await page.getByText("Workflow details", { exact: true }).click();
    await expect(workflow).toBeVisible();
    await expectNoSidewaysScroll(page);
  });

  test("the review pane follows the session and keeps main changes available", async ({
    page,
    isMobile,
  }) => {
    await page.goto("/chat?id=run_01j9cloud_000&job=wfj_01j9wf&step=wfs_01j9wf_2");
    await expect(page.getByTestId("workflow-transcript")).toContainText("Apply conflict");
    await page.getByRole("button", { name: /^Changes/ }).click();
    const pane = changesPanel(page);
    const scope = pane.getByRole("combobox", { name: "Changes for" });
    await expect(scope).toHaveValue("run_01j9wf_child_003");
    await expect(pane.getByText("Dockerfile", { exact: true })).toHaveCount(0);
    await scope.selectOption("run_01j9cloud_000");
    await expect(pane).toContainText("Dockerfile");
    if (isMobile) {
      await page.setViewportSize({ width: 320, height: 568 });
      await expect(pane.getByRole("button", { name: "Close", exact: true })).toBeInViewport({
        ratio: 1,
      });
    } else {
      const handle = page.getByRole("separator", { name: "Resize review pane" });
      await expect(page.getByRole("navigation", { name: "Workflow sessions" })).toBeVisible();
      const before = (await pane.boundingBox())!.width;
      await handle.press("ArrowLeft");
      await expect.poll(async () => (await pane.boundingBox())!.width).toBeGreaterThan(before);
      await handle.press("Home");
      await page
        .getByRole("navigation", { name: "Workflow sessions" })
        .getByRole("link", { name: /Verify finding/ })
        .click();
      await expect(scope).toHaveValue("run_01j9wf_child_002");
      await expect(pane.getByText("Dockerfile", { exact: true })).toHaveCount(0);
    }
    await pane.getByRole("button", { name: "Show session details" }).click();
    const details = page.getByRole("complementary", { name: "Details panel" });
    await expect(details).toBeVisible();
    await expect(
      details
        .getByRole("definition")
        .filter({ hasText: isMobile ? "run_01j9wf_child_003" : "run_01j9wf_child_002" }),
    ).toBeVisible();
    await expect(details.getByRole("button", { name: "Score this run" })).toHaveCount(0);
    await page.getByRole("button", { name: "Show file changes" }).click();
    await expect(pane).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("workflow-transcript")).toBeVisible();
    await expect(page.getByRole("button", { name: /^Changes/ })).toBeFocused();
    await expectNoSidewaysScroll(page);
  });

  test("the Blueprint pane switches between changes, stages and details in place", async ({
    page,
    isMobile,
  }) => {
    if (isMobile) await page.setViewportSize({ width: 320, height: 568 });
    await page.goto("/chat?id=task_01j9done_oauth");
    const changes = page.getByRole("button", { name: /^Changes/ });
    await changes.click();
    const panels = page.getByRole("group", { name: "Review panels" });
    if (!isMobile) {
      await expect(page.getByRole("navigation", { name: "Workflow sessions" })).toBeVisible();
      await page.getByRole("separator", { name: "Resize review pane" }).press("Home");
    }
    await expect(changesPanel(page).getByRole("button", { name: "Close", exact: true })).toBeInViewport(
      { ratio: 1 },
    );
    await panels.getByRole("button", { name: "Show Blueprint stages" }).click();
    const outline = page.getByRole("list", { name: "All stages" });
    await expect(outline).toBeVisible();
    await panels.getByRole("button", { name: "Show session details" }).click();
    await expect(page.getByRole("region", { name: "Details" })).toBeVisible();
    await panels.getByRole("button", { name: "Show Blueprint stages" }).click();
    if (!isMobile) await page.getByRole("button", { name: "Use the full width" }).click();
    await outline.getByRole("button", { name: /^Spec/ }).click();
    await expect(messages(page).getByRole("heading", { name: "Spec", exact: true })).toBeFocused();
    if (!isMobile) {
      await page.keyboard.press("Escape");
      await expect(changes).toBeFocused();
    }
    await expectNoSidewaysScroll(page);
  });

  test("Blueprint sessions show only their own approvals and step details", async ({
    page,
    isMobile,
  }) => {
    await page.goto("/chat?id=task_01j9spec_checkout");
    const sessions = await openSessions(page, isMobile);
    await sessions.getByRole("link", { name: /Factory Foreman/ }).click();
    await expect(page.getByText("Another session needs approval.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Approve", exact: true })).toHaveCount(0);
    const detailsButton = page.getByRole("button", { name: "Details", exact: true });
    const details = page.getByRole("complementary", { name: "Details panel" });
    await detailsButton.click();
    await expect(details).toContainText("No steps recorded for this session.");
    await page.keyboard.press("Escape");
    await page.getByRole("link", { name: "Overview", exact: true }).click();
    await expect(page.getByRole("button", { name: "Approve", exact: true })).toBeVisible();

    await page.goto("/chat?id=task_01j9run_egress");
    await openSessions(page, isMobile);
    await sessions.getByRole("link", { name: /task-worker/ }).click();
    await detailsButton.click();
    await expect(details.getByLabel("Step")).toHaveValue("run_01j9egress_spec");
    await details.getByLabel("Step").selectOption("run_01j9egress_triage");
    await page.keyboard.press("Escape");
    await openSessions(page, isMobile);
    await sessions.getByRole("link", { name: /implementer/ }).click();
    await expect(messageBox(page)).toHaveAttribute("placeholder", "Send a follow-up");
    await detailsButton.click();
    await expect(details.getByText("run_01j9cloud_002", { exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await page.goBack();
    await detailsButton.click();
    await expect(details.getByLabel("Step")).toHaveValue("run_01j9egress_triage");
    await expectNoSidewaysScroll(page);
  });

  test("the reader remembers its place across sessions, drafts and pane changes", async ({
    page,
    isMobile,
  }) => {
    await page.setViewportSize({ width: isMobile ? 390 : 1440, height: 585 });
    await page.goto("/chat?id=task_01j9run_egress");
    const reader = messages(page);
    const scroll = () => reader.evaluate((el) => el.scrollTop);
    await expect.poll(scroll).toBeGreaterThan(80);
    await reader.evaluate((el) => el.scrollTo(0, 20));
    await expect(page.getByRole("button", { name: "Jump to latest" })).toBeVisible();
    await messageBox(page).fill("Recheck the tests before merging.");
    const sessions = await openSessions(page, isMobile);
    await sessions.getByRole("link", { name: /Factory Foreman/ }).click();
    await expect(page).toHaveURL(/session=.*-root/);
    await openSessions(page, isMobile);
    await sessions.getByRole("link", { name: /Overview/ }).click();
    await expect(messageBox(page)).toHaveValue("Recheck the tests before merging.");
    await expect.poll(scroll).toBe(20);
    await page.getByRole("button", { name: "Details", exact: true }).click();
    if (!isMobile) {
      await page.getByRole("separator", { name: "Resize review pane" }).press("End");
      await page.getByRole("button", { name: "Use the full width" }).click();
    }
    await page.keyboard.press("Escape");
    await expect.poll(scroll).toBe(20);
    await page.getByRole("button", { name: "Jump to latest" }).click();
    await expect.poll(scroll).toBeGreaterThan(80);
    await expectNoSidewaysScroll(page);
  });

  test("a long draft leaves room for the conversation and approval on short screens", async ({
    page,
    isMobile,
  }) => {
    await page.setViewportSize(isMobile ? { width: 320, height: 568 } : { width: 667, height: 375 });
    await page.goto(
      "/chat?id=task_01j9spec_checkout&session=sess-sample-task_01j9spec_checkout-task-worker",
    );
    const text = Array.from({ length: 8 }, (_, i) => `Item ${i + 1}. Keep the logs.`).join("\n");
    const field = messageBox(page);
    await field.fill(text);
    await expect(field).toHaveValue(text);
    await expect(field).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole("button", { name: "Send", exact: true })).toBeInViewport({ ratio: 1 });
    await expect.poll(() => messages(page).evaluate((el) => el.clientHeight)).toBeGreaterThan(40);
    const approve = page.getByRole("button", { name: "Approve", exact: true });
    // The textarea can end on a fractional CSS pixel. Verify the button can actually be tapped.
    await approve.click({ trial: true });
    await expect(approve).toBeInViewport({ ratio: 0.99 });
    await expect(field).toHaveValue(text);
    await expectNoSidewaysScroll(page);
  });

  test("ordinary runs don't show a workflow panel", async ({ page }) => {
    await page.goto("/chat?id=run_01j9cloud_004");
    await expect(messageBox(page)).toBeVisible();
    await expect(page.getByRole("region", { name: "Dynamic workflow" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Workflow map" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /^Sessions/ })).toHaveCount(0);
  });

  test("nothing pretends to work, and typed text stays", async ({ page }) => {
    await page.goto("/chat?id=task_01j9spec_checkout");
    await messageBox(page).fill("Keep the old table");
    await messageBox(page).press("Control+Enter");
    await expect(messageBox(page)).toHaveValue("Keep the old table");
    await page.getByRole("button", { name: "Approve" }).click();
    await expect(status(page)).toHaveText("Waiting for your approval");
  });

  test("an unknown ID says so", async ({ page }) => {
    await page.goto("/chat?id=run_missing");
    await expect(page.getByText("There's no run with the ID run_missing.")).toBeVisible();
  });

  for (const from of [
    "/runs?run=run_01j9cloud_000",
    "/runs?runId=run_01j9cloud_000",
    "/?run=run_01j9cloud_000",
  ]) {
    test(`${from} opens the chat`, async ({ page }) => {
      await page.goto(from);
      await page.waitForURL("**/chat?id=run_01j9cloud_000");
      await expect(status(page)).toHaveText("The PR is ready");
    });
  }

  test("the sidebar opens other chats and can be hidden", async ({ page, isMobile }) => {
    await page.goto("/chat?id=task_01j9spec_checkout");
    const sidebar = page.getByRole("navigation", { name: "Runs" });
    if (isMobile) {
      await expect(sidebar).toBeHidden();
      await page.getByRole("link", { name: "All runs" }).click();
      await expect(launchControl(page)).toBeVisible();
      return;
    }
    const failed = sidebar.getByRole("link", { name: /^Harden Stripe/ });
    await expect(failed).toBeVisible();
    await failed.click();
    await expect(failure(page)).toBeVisible();
    await expect(failed).toHaveAttribute("aria-current", "page");
    await sidebar.getByRole("link", { name: "Add idempotency keys" }).click();
    await expect(sidebar.getByRole("link", { name: /^Harden Stripe/ })).toBeVisible();

    await page.getByRole("button", { name: "Hide sidebar" }).click();
    await expect(sidebar).toBeHidden();
    await page.reload();
    await expect(messageBox(page)).toBeVisible();
    await expect(sidebar).toBeHidden();
    await page.getByRole("button", { name: "Show sidebar" }).click();
    await expect(sidebar).toBeVisible();
  });
});

test.describe("live", () => {
  test.use({ baseURL: SCRIPTED_URL });

  test("a long conversation scrolls to the end, with the message box in reach", async ({
    page,
    request,
  }) => {
    const steps = Array.from({ length: 80 }, (_, i) => `${i + 1}. Check cart ${i + 1}`).join("\n");
    const id = await startRun(request, `Check every cart\n${steps}`);
    await page.goto(`/chat?id=${id}`);
    await expect(status(page)).toHaveText("Finished", { timeout: 15_000 });
    const last = messages(page).getByText("Check cart 80").last();
    await expect(last).toBeInViewport();

    await messages(page).evaluate((el) => el.scrollTo(0, 0));
    await expect(last).not.toBeInViewport();
    await expect(page.getByRole("button", { name: "Jump to latest" })).toBeVisible();
    await wheelTo(page, messages(page), last);
    await expect(messageBox(page)).toBeInViewport();
    await expect(page.getByRole("button", { name: "Jump to latest" })).toBeHidden();
    await expectNoSidewaysScroll(page);
  });

  test("new output leaves a reader who just scrolled up where they are", async ({ page, request }) => {
    // Scroll events come a frame late. Holding them back lets the new output always come first.
    await page.addInitScript(() => {
      window.addEventListener("scroll", (event) => event.stopImmediatePropagation(), true);
    });
    const steps = Array.from({ length: 80 }, (_, i) => `${i + 1}. Check cart ${i + 1}`).join("\n");
    const id = await startRun(request, `Check each cart\n${steps}`);
    await page.goto(`/chat?id=${id}`);
    await expect(status(page)).toHaveText("Finished", { timeout: 15_000 });

    await messages(page).evaluate((el) => el.scrollTo(0, 0));
    await request.post(`/api/v1/runs/${id}/followups`, { data: { content: "Check gift cards too" } });
    await expect(messages(page).getByText("Finished: Check gift cards too")).toBeVisible();
    expect(await messages(page).evaluate((el) => el.scrollTop)).toBe(0);
    await expect(page.getByRole("button", { name: "Jump to latest" })).toBeVisible();
  });

  test("asking for changes from the message box reruns the step", async ({ page, request }) => {
    const { task } = await startTask(request, "Add a database schema migration for saved carts");
    await page.goto(`/chat?id=${task.id}`);
    await expect(status(page)).toHaveText("Waiting for your approval");

    const answered = page.waitForRequest("**/api/gates/*/respond*");
    await messageBox(page).fill("Use a 7-day expiry instead");
    await messageBox(page).press("Control+Enter");
    expect((await answered).postDataJSON()).toEqual({
      answer: "revise",
      note: "Use a 7-day expiry instead",
    });

    await expect(messages(page).getByText("Changes requested")).toBeVisible();
    await expect(messages(page).getByText("Use a 7-day expiry instead", { exact: true })).toBeVisible();
    // The agent answers with its prompt, so this shows that the note reached it.
    await expect(messages(page).getByText(/Finished: [\s\S]*Use a 7-day expiry instead/)).toBeVisible();
    await expect(status(page)).toHaveText("Waiting for your approval");
    await expect(messageBox(page)).toHaveValue("");

    await page.getByRole("button", { name: "Approve" }).click();
    await expect(status(page)).toHaveText("Finished", { timeout: 15_000 });
    await expect(messages(page).getByText("Approved", { exact: true })).toBeVisible();
    await expect(messages(page).getByText("Add a database schema migration for saved carts", { exact: true })).toHaveCount(1);
  });

  test("a request for changes that never arrived gives the text back", async ({
    page,
    request,
    consoleErrors,
  }) => {
    await page.route("**/api/gates/*/respond*", (route) => route.abort(), { times: 1 });
    const { task } = await startTask(request, "Add a database schema migration for gift cards");
    await page.goto(`/chat?id=${task.id}`);
    await messageBox(page).fill("Split it in two");
    await page.getByRole("button", { name: "Send" }).click();
    await expect(page.getByRole("region", { name: "Chat" }).getByRole("alert")).toContainText(
      "That message didn't go through.",
    );
    await expect(messageBox(page)).toHaveValue("Split it in two");
    expect(consoleErrors.filter((text) => !text.includes("ERR_FAILED"))).toEqual([]);
    consoleErrors.length = 0;
  });

  test("a slow approval shows Approving, then moves on before the server replies", async ({
    page,
    request,
  }) => {
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route("**/api/gates/*/respond*", async (route) => {
      await released;
      await route.fetch();
      await new Promise(() => {});
    });
    const { task } = await startTask(request, "Add a database schema migration for returns");
    await page.goto(`/chat?id=${task.id}`);
    await page.getByRole("button", { name: "Approve" }).click();
    await expect(status(page)).toHaveText("Approving");
    release();
    await expect(status(page)).toHaveText("Finished", { timeout: 15_000 });
  });

  test("a finished Blueprint continues in a new run", async ({ page, request }) => {
    const { task, openGate } = await startTask(request, "Add a database schema migration for tax");
    await request.post(`/api/gates/${openGate!.id}/respond`, { data: { answer: "approved" } });
    await page.goto(`/chat?id=${task.id}`);
    await expect(messageBox(page)).toHaveAttribute("placeholder", "Start a new run to continue");
    await messageBox(page).fill("Now add a rollback");
    await messageBox(page).press("Meta+Enter");
    await page.waitForURL(/\/chat\?id=run-/);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Now add a rollback");
    await expect(status(page)).toHaveText("Finished", { timeout: 15_000 });
  });

  test("a working run queues messages, sends one now, and stops", async ({ page, request }) => {
    const id = await startRun(request, "Keep working on the cart");
    await page.goto(`/chat?id=${id}`);
    await expect(messages(page).getByText(/Running bun test cart/)).toBeVisible();

    await messageBox(page).fill("Keep working, but skip refunds");
    await page.getByRole("button", { name: "Send" }).click();
    await expect(messages(page).getByText("Sends when this step finishes")).toBeVisible();
    await page.getByRole("button", { name: "Send now" }).click();
    await expect(messages(page).getByText("Sends when this step finishes")).toBeHidden();
    await expect(status(page)).toHaveText("Working");

    await page.getByRole("button", { name: "Stop", exact: true }).click();
    await expect(status(page)).toHaveText("Stopped");
    await expect(messageBox(page)).toBeEnabled();
  });

  test("a failed run can be tried again", async ({ page, request }) => {
    const id = await startRun(request, "Fail on purpose");
    await page.goto(`/chat?id=${id}`);
    await expect(failure(page)).toBeVisible();
    const sent = page.waitForRequest("**/followups");
    await page.getByRole("button", { name: "Try again" }).click();
    expect((await sent).postDataJSON()).toEqual({
      author: "web-user",
      content: expect.stringContaining("The previous turn failed with"),
    });
  });

  test("replies to a finished run arrive without a reload", async ({ page, request }) => {
    const id = await startRun(request, "Say hello");
    await page.goto(`/chat?id=${id}`);
    await expect(status(page)).toHaveText("Finished", { timeout: 15_000 });
    await messageBox(page).fill("Say goodbye");
    await messageBox(page).press("Control+Enter");
    await expect(messages(page).getByText(/Finished: [\s\S]*Say goodbye/)).toBeVisible();
    await expect(messages(page).getByText("Say goodbye", { exact: true })).toHaveCount(1);
  });

  test("a workflow panel reconciles updated job status from run detail on refresh", async ({
    page,
    request,
  }) => {
    const id = await startRun(request, "Say hello");
    const childId = await startRun(request, "Child run for workflow link");
    let status: "running" | "completed" = "running";
    await page.route(`**/api/v1/runs/${id}`, async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const response = await route.fetch();
      const body = (await response.json()) as Record<string, unknown>;
      const base = Date.parse("2026-12-22T10:00:00.000Z");
      const workflowJobs = [
        {
          id: "wfj_e2e_refresh",
          planRevision: 1,
          status,
          graph: {
            phases: [{ id: "review", title: "Review" }],
            nodes: [
              { id: "review-auth", worker: "reviewer", title: "Review auth.ts", phase: "review" },
            ],
            edges: [],
          },
          workers: [
            {
              name: "reviewer",
              systemPrompt: "Review the diff carefully.",
              role: "review",
              harness: "scripted",
              model: "scripted-1",
              skills: [],
              applyChanges: false,
            },
          ],
          steps: [
            {
              id: "wfs_e2e_refresh_0",
              ordinal: 0,
              callHash: "hash-0",
              workerName: "reviewer",
              title: "Review auth.ts",
              nodeId: "review-auth",
              prompt: "Review auth.ts",
              changes: "none",
              childRunId: childId,
              status: status === "completed" ? "succeeded" : "running",
              ...(status === "completed" ? { result: { verdict: "approve" } } : {}),
              createdAt: new Date(base).toISOString(),
              startedAt: new Date(base).toISOString(),
              ...(status === "completed" ? { finishedAt: new Date(base + 5000).toISOString() } : {}),
            },
          ],
          createdAt: new Date(base).toISOString(),
          startedAt: new Date(base).toISOString(),
          ...(status === "completed" ? { finishedAt: new Date(base + 6000).toISOString() } : {}),
          updatedAt: new Date(base + (status === "completed" ? 6000 : 1000)).toISOString(),
        },
      ];
      await route.fulfill({ response, json: { ...body, workflowJobs } });
    });

    await page.goto(`/chat?id=${id}`);
    const workflow = page.getByRole("region", { name: "Dynamic workflow" });
    const map = page.getByRole("button", { name: "Workflow map" });
    const node = page.getByTestId("workflow-graph-node-review-auth");
    const details = page.getByRole("button", { name: "Details", exact: true });
    await map.click();
    await expect(node).toHaveAttribute("data-status", "running");
    await page.keyboard.press("Escape");
    await details.click();
    await page.getByText("Workflow details", { exact: true }).click();
    await expect(workflow).toBeVisible();
    await expect(workflow.getByRole("region", { name: "Workers" })).toContainText("reviewer");
    await expect(workflow.getByText("Running", { exact: true }).first()).toBeVisible();
    const childLink = workflow.getByRole("link", { name: childId });
    await expect(childLink).toHaveAttribute("href", `/chat?id=${childId}`);
    await expect(
      workflow.getByRole("list", { name: "Workflow steps" }).getByRole("listitem"),
    ).toHaveCount(1);

    // Selecting the step loads its child run transcript lazily from the live API.
    await workflow.getByRole("button", { name: /Show transcript for step 1/ }).click();
    const transcript = page.getByRole("region", { name: "Workflow transcript: Review auth.ts" });
    await expect(transcript).toBeVisible();
    await expect(transcript).toContainText("Child run for workflow link");
    await expectChildLink(page, transcript, `/chat?id=${childId}`);
    await expectNoSidewaysScroll(page);

    status = "completed";
    await page.reload();
    await expect(transcript).toContainText("Child run for workflow link");
    await map.click();
    await expect(node).toHaveAttribute("data-status", "succeeded");
    await page.keyboard.press("Escape");
    await details.click();
    await page.getByText("Workflow details", { exact: true }).click();
    await expect(workflow.getByText("Completed", { exact: true })).toBeVisible();
    await expect(workflow.getByText("Succeeded", { exact: true }).first()).toBeVisible();
    await expect(workflow.getByText("Structured result (JSON)")).toBeVisible();
    await expectNoSidewaysScroll(page);
  });

  test("a planned link follows its visit and a late transcript cannot overwrite a different step", async ({
    page,
    request,
    isMobile,
  }) => {
    const id = await startRun(request, "Coordinate a review");
    const first = await startRun(request, "Check the first file");
    const second = await startRun(request, "Check the second file");
    const job = getSampleRunDetail("run_01j9cloud_000")!.workflowJobs![0]!;
    let dispatched = false;
    await page.route(`**/api/v1/runs/${id}`, async (route) => {
      const response = await route.fetch();
      const detail = await response.json();
      const steps = job.steps.slice(0, dispatched ? 2 : 1).map((step, index) => ({
        ...step,
        childRunId: index === 0 ? first : second,
      }));
      await route.fulfill({ response, json: { ...detail, workflowJobs: [{ ...job, steps }] } });
    });
    let release = () => {};
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(`**/api/v1/runs/${second}`, async (route) => {
      await waiting;
      await route.continue();
    });
    await page.goto(`/chat?id=${id}&job=${job.id}&node=${job.steps[1]!.nodeId}`);
    const transcript = page.getByTestId("workflow-transcript");
    await expect(transcript).toContainText("hasn't started yet");
    await expect(messageBox(page)).toHaveCount(0);
    dispatched = true;
    await page.reload();
    await expect(page).toHaveURL(new RegExp(`step=${job.steps[1]!.id}$`));
    await expect(transcript).toContainText("Loading transcript");
    const sessions = await openSessions(page, isMobile);
    await sessions.getByRole("link", { name: /Review auth guardrails/ }).click();
    await expect(transcript).toContainText("Check the first file");
    const late = page.waitForResponse(`**/api/v1/runs/${second}/events`);
    release();
    await late;
    await expect(transcript).toContainText("Check the first file");
    await expect(transcript).not.toContainText("Check the second file");
    await page.goBack();
    await expect(transcript).toContainText("Check the second file");
    await expectNoSidewaysScroll(page);
  });

  test("a repeat-visit node keeps aggregate activity visible while visiting each step", async ({
    page,
    request,
    isMobile,
  }) => {
    const id = await startRun(request, "Coordinate a repeat review");
    const base = Date.parse("2026-12-22T10:00:00.000Z");
    const workflowJobs = [
      {
        id: "wfj_e2e_activity",
        planRevision: 1,
        status: "running",
        graph: {
          phases: [{ id: "review", title: "Review" }],
          nodes: [
            { id: "review-auth", worker: "reviewer", title: "Review auth.ts", phase: "review" },
          ],
          edges: [],
        },
        workers: [
          {
            name: "reviewer",
            systemPrompt: "Review the diff carefully.",
            role: "review",
            harness: "scripted",
            model: "scripted-1",
            skills: [],
            applyChanges: false,
          },
        ],
        steps: [
          {
            id: "wfs_e2e_activity_0",
            ordinal: 0,
            callHash: "hash-activity-0",
            workerName: "reviewer",
            title: "Review auth.ts",
            nodeId: "review-auth",
            prompt: "Review auth.ts",
            changes: "none",
            status: "running",
            createdAt: new Date(base).toISOString(),
            startedAt: new Date(base).toISOString(),
          },
          {
            id: "wfs_e2e_activity_1",
            ordinal: 1,
            callHash: "hash-activity-1",
            workerName: "reviewer",
            title: "Review auth.ts",
            nodeId: "review-auth",
            prompt: "Review auth.ts",
            changes: "none",
            status: "succeeded",
            result: { verdict: "approve" },
            createdAt: new Date(base + 5000).toISOString(),
            startedAt: new Date(base + 5000).toISOString(),
            finishedAt: new Date(base + 9000).toISOString(),
          },
        ],
        createdAt: new Date(base).toISOString(),
        startedAt: new Date(base).toISOString(),
        updatedAt: new Date(base + 1000).toISOString(),
      },
    ];
    await page.route(`**/api/v1/runs/${id}`, async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const response = await route.fetch();
      const body = (await response.json()) as Record<string, unknown>;
      await route.fulfill({ response, json: { ...body, workflowJobs } });
    });

    const visitUrl = (step: string) =>
      `/chat?id=${id}&job=wfj_e2e_activity&step=wfs_e2e_activity_${step}`;
    const openMap = async (active: boolean) => {
      await page.getByRole("button", { name: "Workflow map" }).click();
      const graph = page.getByRole("dialog", { name: "Workflow map" });
      await expect(graph).toBeVisible();
      const node = graph.getByTestId("workflow-graph-node-review-auth");
      await expect(node).toHaveAttribute("data-status", "running");
      await expect(node).toContainText("Review auth.ts");
      await expect(node).toContainText("Running");
      const button = graph.getByRole("button", { name: /Review auth\.ts/ });
      await expect(button).toHaveAttribute("aria-pressed", String(active));
      return { graph, button };
    };

    await page.goto(`/chat?id=${id}`);
    // Existing sessions keep each visit's own status.
    const sessions = await openSessions(page, isMobile);
    await expect(
      sessions.getByRole("link", { name: /Review auth\.ts · step 1/ }),
    ).toContainText("Running");
    await expect(
      sessions.getByRole("link", { name: /Review auth\.ts · step 2/ }),
    ).toContainText("Succeeded");
    if (isMobile) {
      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog", { name: "Choose a session" })).toBeHidden();
    }

    // Main chat shows aggregate activity and the node opens the latest visit.
    const firstMap = await openMap(false);
    await firstMap.button.click();
    await expect(firstMap.graph).toBeHidden();
    await expect(page).toHaveURL(new RegExp(`/chat\\?id=${id}&job=wfj_e2e_activity&step=wfs_e2e_activity_1$`));

    // An explicit visit keeps its own selection while the map still shows its aggregate activity.
    await page.goto(visitUrl("0"));
    const visitOneMap = await openMap(true);
    await visitOneMap.button.click();
    await expect(visitOneMap.graph).toBeHidden();
    await expect(page).toHaveURL(/job=wfj_e2e_activity&step=wfs_e2e_activity_0$/);

    await page.goto(visitUrl("1"));
    const visitTwoMap = await openMap(true);
    await visitTwoMap.button.click();
    await expect(visitTwoMap.graph).toBeHidden();
    await expect(page).toHaveURL(/job=wfj_e2e_activity&step=wfs_e2e_activity_1$/);
    await expectNoSidewaysScroll(page);
  });

  test("an active child transcript refreshes live while its step is selected", async ({
    page,
    request,
  }) => {
    const id = await startRun(request, "Say hello");
    const childId = await startRun(request, "Child run for live transcript");
    const base = Date.parse("2026-12-22T10:00:00.000Z");
    const workflowJobs = [
      {
        id: "wfj_e2e_live",
        planRevision: 1,
        status: "running",
        graph: {
          phases: [{ id: "review", title: "Review" }],
          nodes: [{ id: "review-live", worker: "reviewer", title: "Review live", phase: "review" }],
          edges: [],
        },
        workers: [
          {
            name: "reviewer",
            systemPrompt: "Review the diff carefully.",
            role: "review",
            harness: "scripted",
            model: "scripted-1",
            skills: [],
            applyChanges: false,
          },
        ],
        steps: [
          {
            id: "wfs_e2e_live_0",
            ordinal: 0,
            callHash: "hash-live",
            workerName: "reviewer",
            title: "Review live",
            nodeId: "review-live",
            prompt: "Review live",
            changes: "none",
            childRunId: childId,
            status: "running",
            createdAt: new Date(base).toISOString(),
            startedAt: new Date(base).toISOString(),
          },
        ],
        createdAt: new Date(base).toISOString(),
        startedAt: new Date(base).toISOString(),
        updatedAt: new Date(base + 1000).toISOString(),
      },
    ];
    await page.route(`**/api/v1/runs/${id}`, async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const response = await route.fetch();
      const body = (await response.json()) as Record<string, unknown>;
      await route.fulfill({ response, json: { ...body, workflowJobs } });
    });
    let childLoads = 0;
    await page.route(`**/api/v1/runs/${childId}`, async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      childLoads += 1;
      const response = await route.fetch();
      const body = (await response.json()) as {
        run: Record<string, unknown>;
        messages: Array<Record<string, unknown>>;
      };
      const live = childLoads > 1;
      await route.fulfill({
        response,
        json: {
          ...body,
          run: {
            ...body.run,
            status: live ? "running" : "paused_on_gate",
            updatedAt: new Date(base + (live ? 4000 : 1000)).toISOString(),
          },
          messages: [
            ...body.messages,
            ...(live
              ? [
                  {
                    id: "msg_live_child_progress",
                    runId: childId,
                    seq: body.messages.length + 1,
                    role: "user",
                    author: "workflow",
                    content: "Live child progress update",
                    status: "completed",
                    createdAt: new Date(base + 3000).toISOString(),
                    startedAt: new Date(base + 3000).toISOString(),
                  },
                ]
              : []),
          ],
        },
      });
    });

    await page.goto(`/chat?id=${id}`);
    await page.getByRole("button", { name: "Workflow map" }).click();
    await page
      .getByRole("dialog", { name: "Workflow map" })
      .getByRole("button", { name: /Review live/ })
      .click();
    const transcript = page.getByRole("region", { name: "Workflow transcript: Review live" });
    await expect(transcript).toBeVisible();
    await expect(transcript).toContainText("Child run for live transcript");
    // A child can resume after an approval without another event on the root chat.
    await expect(transcript).toContainText("Live child progress update", { timeout: 10_000 });
    expect(childLoads).toBeGreaterThan(1);
    await expectNoSidewaysScroll(page);
  });

  test("a dropped stream catches up when it reconnects", async ({ page, request }) => {
    let reconnect = () => {};
    const reconnectAllowed = new Promise<void>((resolve) => {
      reconnect = resolve;
    });
    let connections = 0;
    await page.route("**/api/events/stream?blueprintRunId=*", async (route) => {
      connections += 1;
      if (connections === 1) {
        await route.fulfill({
          contentType: "text/event-stream",
          body: "retry: 1000\n\n",
        });
        return;
      }
      await reconnectAllowed;
      await route.continue();
    });
    const { task, openGate } = await startTask(request, "Add a database schema migration for stock");
    await page.goto(`/chat?id=${task.id}`);
    await expect(status(page)).toHaveText("Waiting for your approval");
    await expect.poll(() => connections).toBe(2);
    await request.post(`/api/gates/${openGate!.id}/respond`, { data: { answer: "approved" } });
    await expect(status(page)).toHaveText("Waiting for your approval");
    reconnect();
    await expect(status(page)).toHaveText("Finished", { timeout: 15_000 });
  });

  test("a failed reload says so and tries again", async ({ page, request, consoleErrors }) => {
    const { task, openGate } = await startTask(request, "Add a database schema migration for shops");
    await page.goto(`/chat?id=${task.id}`);
    await expect(status(page)).toHaveText("Waiting for your approval");
    const block = "**/api/v1/runs/*";
    await page.route(block, (route) => route.abort());
    await request.post(`/api/gates/${openGate!.id}/respond`, { data: { answer: "approved" } });
    await expect(page.getByText("this chat may be out of date")).toBeVisible();
    await expect(page.getByText("Sample Data Preview")).toBeHidden();
    await page.unroute(block);
    await expect(status(page)).toHaveText("Finished", { timeout: 10_000 });
    await expect(page.getByText("this chat may be out of date")).toBeHidden();
    expect(consoleErrors.filter((text) => !text.includes("ERR_FAILED"))).toEqual([]);
    consoleErrors.length = 0;
  });
});

test.describe("with sign-in on", () => {
  test.use({ baseURL: AUTH_URL });

  test("viewers can read a chat but not act on it", async ({ page, request, consoleErrors, isMobile }) => {
    const { task } = await startTask(
      request,
      "Add a database schema migration for seats",
      { authorization: `Bearer ${OPERATOR_KEY}` },
      SHARED_FACTORY_ID,
    );
    await signIn(page, VIEWER_KEY);
    if (isMobile) await openHomeDrawer(page);
    await expect(page.getByRole("link", { name: "Settings", exact: true })).toBeVisible();
    await page.goto(`/chat?id=${task.id}`);
    await expect(page.getByText("Your account can't approve this.")).toBeVisible();
    await expect(page.getByRole("form", { name: "Message" })).toBeHidden();
    await expect(page.getByRole("button", { name: "Approve" })).toHaveCount(0);
    await page.getByRole("button", { name: "Details" }).click();
    await expect(page.getByRole("button", { name: "Score this run" })).toHaveCount(0);
    expect(consoleErrors.filter((text) => !text.includes("401"))).toEqual([]);
    consoleErrors.length = 0;
  });
});
