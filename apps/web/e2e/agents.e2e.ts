import { expect, expectNoSidewaysScroll, type Page, test, useSampleData } from "./fixtures";
import { SCRIPTED_URL } from "./servers";

const MIXED_TASK = "/chat?id=task_01j9done_oauth";
const RUN_WITH_SUB_AGENT = "/chat?id=run_01j9cloud_002";

const chat = (page: Page) => page.getByRole("region", { name: "Chat" });
const promptBox = (page: Page) => page.getByRole("form", { name: "New run" });
const openStages = (page: Page) => page.getByRole("button", { name: "All stages" }).click();
const details = (page: Page, label: string) =>
  page
    .getByRole("region", { name: "Details" })
    .getByRole("term")
    .filter({ hasText: new RegExp(`^${label}$`) })
    .locator("xpath=following-sibling::dd[1]");

test.describe("sample data", () => {
  test.beforeEach(({ page }) => useSampleData(page));

  test("every run on the home page names its agent", async ({ page }) => {
    await page.goto("/");
    const row = (text: string) => page.getByRole("listitem").filter({ hasText: text });
    await expect(row("Add idempotency keys")).toContainText("Agent: Claude Code, claude-sonnet-4-6");
    await expect(row("Migrate storefront OAuth")).toContainText("Agent: Claude Code and Codex");
    await expect(row("Harden Stripe")).toContainText("Agent: OpenCode, claude-sonnet-4-6");
    await expect(row("Generate OpenAPI")).toContainText("Agent: Gemini CLI, gemini-2.5-pro");
    await expect(row("Bump the storefront")).toContainText("Agent: Codex, gpt-5-codex");
    await expectNoSidewaysScroll(page);
  });

  test("the prompt box says what a run will use, and follows the options", async ({ page }) => {
    await page.goto("/");
    await expect(promptBox(page)).toContainText("Uses Claude Code with claude-sonnet-4-6.");

    await page.getByRole("button", { name: "Options" }).click();
    const agent = page.getByLabel("Agent", { exact: true });
    await expect(agent.getByRole("option")).toHaveText([
      "Default (Claude Code)",
      "Claude Code",
      "Codex",
      "OpenCode",
      "Gemini CLI",
      "Pi",
      "Practice agent (dry run)",
    ]);
    await page.getByLabel("Worker").selectOption("implementer");
    await expect(promptBox(page)).toContainText("Uses Codex with gpt-5-codex.");
    await agent.selectOption("Gemini CLI");
    await expect(promptBox(page)).toContainText("Uses Gemini CLI with its default model.");
    await page.getByLabel("Model").fill("gemini-2.5-pro");
    await expect(promptBox(page)).toContainText("Uses Gemini CLI with gemini-2.5-pro.");
    await agent.selectOption("Practice agent (dry run)");
    await expect(promptBox(page)).toContainText("Uses the practice agent, a dry run");

    await page.getByText("Blueprint", { exact: true }).click();
    await expect(promptBox(page)).toContainText(
      "Uses Claude Code with claude-sonnet-4-6 for Triage, Spec and Handoff, and Codex with gpt-5-codex for Implement.",
    );
    await expectNoSidewaysScroll(page);
  });

  test("stages with different agents each name theirs", async ({ page, isMobile }) => {
    await page.goto(MIXED_TASK);
    await expect(chat(page)).toContainText("Agent: Claude Code and Codex");
    for (const other of ["Terminal", "Chat"]) {
      await expect(chat(page).getByText("Codex, gpt-5-codex")).toBeVisible();
      await expect(chat(page).getByText("Claude Code, claude-sonnet-4-6").last()).toBeVisible();
      await expectNoSidewaysScroll(page);
      await page.getByRole("button", { name: other, exact: true }).click();
    }

    await openStages(page);
    const stages = page.getByRole("list", { name: "All stages" }).getByRole("listitem");
    await expect(stages.filter({ hasText: "Implement" })).toContainText("Codex, gpt-5-codex");
    await expect(stages.filter({ hasText: "Spec" })).toContainText("Claude Code, claude-sonnet-4-6");
    await expectNoSidewaysScroll(page);
    if (isMobile) return;
    await page.getByRole("button", { name: "Open graph" }).click();
    await expect(page.getByTitle("Implement: Codex")).toBeVisible();
    await expect(page.getByTitle("Spec: Claude Code")).toBeVisible();
  });

  test("stages that share an agent say it once", async ({ page, isMobile }) => {
    await page.goto(RUN_WITH_SUB_AGENT);
    const shared = page.getByText("Claude Code, claude-sonnet-4-6").filter({ visible: true });
    await expect(shared).toHaveCount(1);
    await openStages(page);
    await expect(page.getByRole("list", { name: "All stages" })).not.toContainText("Claude Code");
    // The panel covers the chat on a phone, so it says it there instead.
    if (isMobile) await expect(page.getByRole("region", { name: "Stages" })).toContainText("Claude Code");
    await expect(shared).toHaveCount(1);
  });

  test("Details names the agent, its model and each sub-agent's", async ({ page }) => {
    await page.goto(RUN_WITH_SUB_AGENT);
    await page.getByRole("button", { name: "Details" }).click();
    await expect(details(page, "Agent")).toHaveText("Claude Code");
    await expect(details(page, "Model")).toHaveText("claude-sonnet-4-6, medium reasoning");
    const panel = page.getByRole("region", { name: "Details" });
    await expect(panel.getByText("Codex, gpt-5-codex")).toBeVisible();
  });
});

test.describe("live", () => {
  test("the practice agent is named, and never given a model", async ({ page, request }) => {
    const response = await request.post("/api/v1/runs", { data: { prompt: "Practise" } });
    const { run } = (await response.json()) as { run: { id: string } };
    await page.goto(`/chat?id=${run.id}`);
    await expect(chat(page)).toContainText("Agent: Practice agent");
    await page.getByRole("button", { name: "Details" }).click();
    await expect(details(page, "Agent")).toHaveText(
      "Practice agent, which uses no model and changes nothing",
    );
    await expect(page.getByRole("term").filter({ hasText: /^Model$/ })).toHaveCount(0);
  });

  test("the server's override wins over the factory in the prompt box", async ({ page }) => {
    await page.goto("/");
    await expect(promptBox(page)).toContainText("Uses the practice agent, a dry run");
    await page.getByRole("button", { name: "Options" }).click();
    await expect(page.getByLabel("Agent", { exact: true }).getByRole("option").first()).toHaveText(
      "Default (Practice agent)",
    );
  });

  test("a server that doesn't say what it uses isn't guessed at", async ({ page }) => {
    await page.route("**/api/health", async (route) => {
      const { runtime: _runtime, ...health } = await (await route.fetch()).json();
      await route.fulfill({ json: health });
    });
    await page.goto("/");
    await expect(promptBox(page)).toContainText("The server doesn't say which agent it will use.");
  });
});

test.describe("an agent that says its model", () => {
  test.use({ baseURL: SCRIPTED_URL });

  test("shows that model, and sub-agents show their own", async ({ page, request }) => {
    const start = async (path: string, data: object) =>
      ((await (await request.post(path, { data })).json()) as { run: { id: string } }).run.id;
    const parentId = await start("/api/v1/runs", { prompt: "keep working", model: "scripted" });
    await page.goto(`/chat?id=${parentId}`);
    await expect(chat(page)).toContainText("Agent: scripted, scripted-1");

    for (const harness of ["mock", "claude-code"]) {
      await start(`/api/v1/runs/${parentId}/children`, { prompt: `Help with ${harness}`, harness });
    }
    await page.reload();
    await page.getByRole("button", { name: "Details" }).click();
    await expect(details(page, "Model")).toHaveText("scripted-1");
    const child = (name: string) =>
      page.getByRole("listitem").filter({ has: page.getByRole("link", { name, exact: true }) });
    await expect(child("Help with mock")).toContainText("Practice agent");
    await expect(child("Help with claude-code")).toContainText("Claude Code");
    await request.post(`/api/v1/runs/${parentId}/cancel`);
  });
});
