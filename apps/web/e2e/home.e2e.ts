import type { APIRequestContext, Route } from "@playwright/test";
import {
  expect,
  expectNoSidewaysScroll,
  homeContent,
  homeRegion,
  homeRow,
  openHomeDrawer,
  reviewHomeApproval,
  type Page,
  signIn,
  test,
  useSampleData,
} from "./fixtures";
import { AUTH_URL, OPERATOR_KEY, SHARED_FACTORY_ID, VIEWER_KEY } from "./servers";

let title: string;

test.beforeEach(({}, testInfo) => {
  title = `Add a database schema migration ${testInfo.project.name}-${testInfo.testId.slice(-6)}-${testInfo.retry}`;
});

const row = (page: Page, text = title) => homeRow(page, text);
const section = (page: Page, name: string) => homeRegion(page, name);
const promptBox = (page: Page) => page.getByRole("textbox", { name: "What needs doing?" });
const searchFor = (text: string) => `/?${new URLSearchParams({ q: text }).toString()}`;

async function createWaitingTask(
  request: APIRequestContext,
  headers = {},
  prompt = title,
  factoryId?: string,
) {
  const response = await request.post("/api/tasks", {
    data: { prompt, ...(factoryId ? { factoryId } : {}) },
    headers,
  });
  const { openGate } = (await response.json()) as { openGate?: { id: string } };
  expect(openGate, "the sample factory pauses schema changes for approval").toBeTruthy();
}

/** Lets a test decide when an approve request reaches the server and when its reply comes back. */
async function holdApproval(page: Page, reply: (route: Route) => Promise<void>) {
  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/gates/*/respond*", async (route) => {
    await released;
    await reply(route);
  });
  return release;
}

test("starting a run sends the choices and remembers them", async ({ page }) => {
  await page.goto("/?new=1");
  await expect(page.getByRole("button", { name: "Start run" })).toBeDisabled();
  await expect(page.getByLabel("Open a draft PR")).toBeDisabled();

  await promptBox(page).fill(title);
  await page.getByRole("button", { name: "Options" }).click();
  await page.getByLabel("Agent", { exact: true }).selectOption("mock");
  await page.getByLabel("Worker").selectOption("implementer");
  const sent = page.waitForRequest(
    (request) => request.method() === "POST" && request.url().endsWith("/api/v1/runs"),
  );
  await promptBox(page).press("Control+Enter");
  expect((await sent).postDataJSON()).toEqual({
    prompt: title,
    worker: "implementer",
    harness: "mock",
    triggerSource: "web",
  });

  await page.waitForURL("**/chat?id=*");
  await expect(page.getByRole("heading", { name: title.slice(0, 60) })).toBeVisible();
  await page.goBack();
  await expect(promptBox(page)).toHaveValue("");
  await expect(page.getByRole("button", { name: "Options 2 changed" })).toBeVisible();
  await page.goto(searchFor(title.slice(0, 60)));
  await expect(row(page, title.slice(0, 60)).first()).toBeVisible();
});

test("a run that can't start keeps the prompt", async ({ page, consoleErrors }) => {
  await page.route("**/api/v1/runs", (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 400, json: { error: "Repository not found." } })
      : route.fallback(),
  );
  await page.goto("/?new=1");
  await page.getByLabel("Repository", { exact: true }).selectOption("other");
  await page.getByLabel("GitHub repository or clone URL").fill("acme-eng/missing");
  await page.getByLabel("Open a draft PR").check();
  await page.getByRole("button", { name: "Options" }).click();
  await page.getByLabel("Open the PR as").selectOption("Ready for review");
  await expect(page.getByLabel("Open a PR", { exact: true })).toBeChecked();
  await promptBox(page).fill(title);
  const sent = page.waitForRequest((request) => request.method() === "POST");
  await page.getByRole("button", { name: "Start run" }).click();
  expect((await sent).postDataJSON().repo).toEqual({
    codeForge: "github",
    owner: "acme-eng",
    name: "missing",
    baseBranch: "main",
    autoCreatePr: true,
    prDraft: false,
  });
  await expect(page.getByRole("form").getByRole("alert")).toContainText("Repository not found.");
  await expect(promptBox(page)).toHaveValue(title);
  expect(consoleErrors.filter((text) => !text.includes("400"))).toEqual([]);
  consoleErrors.length = 0;
});

test("a slow approval moves on before the server replies", async ({ page, request }) => {
  let replied = false;
  let sendReply = () => {};
  const replyAllowed = new Promise<void>((resolve) => {
    sendReply = resolve;
  });
  const release = await holdApproval(page, async (route) => {
    const response = await route.fetch();
    await replyAllowed;
    replied = true;
    await route.fulfill({ response });
  });

  await createWaitingTask(request);
  await page.goto(searchFor(title));
  await expect(section(page, "Needs you")).toContainText(title);
  await reviewHomeApproval(page, title);
  await page.getByRole("button", { name: `Approve: ${title}` }).click();
  await expect(row(page)).toContainText("Approving");
  await expect(page.getByRole("button", { name: `Approve: ${title}` })).toBeHidden();

  release();
  await expect(section(page, "Done")).toContainText(title);
  expect(replied).toBe(false);
  sendReply();
  await expect(section(page, "Done")).toContainText(title);
});

test("a dropped connection after approving is not an error", async ({
  page,
  request,
  consoleErrors,
}) => {
  const release = await holdApproval(page, async (route) => {
    await route.fetch();
    await route.abort();
  });
  await createWaitingTask(request);
  await page.goto(searchFor(title));
  await reviewHomeApproval(page, title);
  await page.getByRole("button", { name: `Approve: ${title}` }).click();
  release();
  await expect(section(page, "Done")).toContainText(title);
  await expect(page.getByText("That approval didn't go through.")).toBeHidden();
  expect(consoleErrors.filter((text) => !text.includes("ERR_FAILED"))).toEqual([]);
  consoleErrors.length = 0;
});

test("an approval that never arrived can be tried again", async ({
  page,
  request,
  consoleErrors,
}) => {
  await page.route("**/api/gates/*/respond*", (route) => route.abort(), { times: 1 });
  await createWaitingTask(request);
  await page.goto(searchFor(title));
  await reviewHomeApproval(page, title);
  const approve = page.getByRole("button", { name: `Approve: ${title}`, exact: true });
  const failure = page.getByText("That approval didn't go through.");
  await approve.click();
  await expect(failure).toBeVisible();

  // Any other work refreshes the page, which must not hide the failure.
  await createWaitingTask(request, {}, `${title} again`);
  await expect(row(page, `${title} again`)).toBeVisible();
  await expect(failure).toBeVisible();

  await approve.click();
  await expect(failure).toBeHidden();
  await expect(section(page, "Done")).toContainText(title);
  expect(consoleErrors.filter((text) => !text.includes("ERR_FAILED"))).toEqual([]);
  consoleErrors.length = 0;
});

test("search filters as you type and closes", async ({ page }) => {
  await useSampleData(page);
  await page.goto("/");
  await page.getByRole("link", { name: "Search runs" }).click();
  await page.getByRole("textbox", { name: "Search runs" }).fill("#191");
  await expect(homeContent(page).getByRole("listitem")).toHaveCount(1);
  await expect(section(page, "Done")).toContainText("Bump the storefront base image");
  await page.getByRole("textbox", { name: "Search runs" }).fill("nothing like this");
  await expect(page.getByText('No recent runs match "nothing like this".')).toBeVisible();
  await page.getByRole("button", { name: "Close search" }).click();
  await expect(section(page, "Needs you")).toBeVisible();
});

test("choosing Blueprint starts a task, and is remembered", async ({ page }) => {
  await page.goto("/?new=1");
  await expect(page.getByRole("radio", { name: "One agent" })).toBeChecked();
  await page.getByText("Blueprint", { exact: true }).click();
  await promptBox(page).fill(title);
  const sent = page.waitForRequest(
    (request) => request.method() === "POST" && request.url().endsWith("/api/v1/runs"),
  );
  await page.getByRole("button", { name: "Start run" }).click();
  expect((await sent).postDataJSON()).toMatchObject({ kind: "blueprint", prompt: title });
  await page.waitForURL("**/chat?id=*");
  await page.goto("/?new=1");
  await expect(page.getByRole("radio", { name: "Blueprint" })).toBeChecked();
});

test("each Blueprint run shows its own stages", async ({ page, request }) => {
  await createWaitingTask(request);
  await page.goto(searchFor(title));
  await expect(row(page)).toContainText(
    "Stages: Triage done, Spec needs approval, Implement still to come, Handoff still to come",
  );
  await reviewHomeApproval(page, title);
  await page.getByRole("button", { name: `Approve: ${title}` }).click();
  await expect(row(page)).toContainText(
    "Stages: Triage done, Spec done, Implement done, Handoff done",
  );
});

test("sample data shows every group and never pretends to approve", async ({ page }) => {
  test.setTimeout(60_000);
  await useSampleData(page);
  await page.goto("/?new=1");
  await expect(section(page, "Needs you").getByRole("listitem")).toHaveCount(3);
  await expect(section(page, "Working").getByRole("listitem")).toHaveCount(2);
  await expect(section(page, "Done").getByRole("listitem")).toHaveCount(1);

  await promptBox(page).fill("Try it out");
  await page.getByRole("button", { name: "Start run" }).click();
  await expect(promptBox(page)).toHaveValue("Try it out");
  await reviewHomeApproval(page, "Add idempotency keys");
  await page.getByRole("button", { name: /^Approve: / }).click();
  await expect(page.getByRole("button", { name: /^Approve: / })).toBeVisible();
  const review = homeRow(page, "Add idempotency keys").getByRole("button", { name: /^Close review/ });
  if (await review.isVisible()) await review.click();
  await expect(section(page, "Needs you").getByRole("listitem")).toHaveCount(3);

  const failed = "Harden Stripe invoice.payment_failed webhook deduplication";
  await homeContent(page).getByRole("link", { name: failed, exact: true }).click();
  await page.waitForURL("**/chat?id=run_01j9cloud_004");
  // Wait until the chat has mounted and recorded the run as opened before leaving it; otherwise a
  // quick back navigation races the mark-opened effect and the row hasn't moved to Done yet.
  await expect(page.getByRole("region", { name: "Messages" })).toBeVisible();
  await expect
    .poll(
      () =>
        page.evaluate(
          () => localStorage.getItem("deepfactory:opened-requests:sample") ?? "",
        ),
      { timeout: 15_000 },
    )
    .toContain("run_01j9cloud_004");
  await page.goto("/");
  const failedRow = section(page, "Done").filter({ hasText: failed });
  await expect(failedRow).toBeVisible({ timeout: 30_000 });
  await expect(failedRow).toContainText("Failed", { timeout: 10_000 });
});

async function expectNewFactoryDialog(page: Page, sidebar: ReturnType<Page["getByRole"]>) {
  await sidebar.getByRole("button", { name: "New factory" }).click();
  const dialog = page.getByRole("dialog", { name: "New factory" });
  await expect(dialog).toBeVisible();
  await dialog.getByText(/Factory definition:/).click();
  const definition = dialog.getByLabel("Factory definition", { exact: true });
  await expect(definition).toBeVisible();
  await expect(definition.locator("option")).toHaveText([
    "Auto (repo definition if present)",
    "Server definition",
    "Repository definition only",
  ]);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
}

test("the home sidebar opens other sessions and factories and can be hidden", async ({
  page,
  isMobile,
}) => {
  await useSampleData(page);
  await page.goto("/");
  const sidebar = page.getByRole("navigation", { name: "Runs" });
  if (isMobile) {
    await expect(sidebar).toBeHidden();
    await openHomeDrawer(page);
    await expect(sidebar).toBeVisible();
    await expect(sidebar.getByRole("link", { name: "New run" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Settings", exact: true })).toBeVisible();
    await expectNewFactoryDialog(page, sidebar);
    await expectNoSidewaysScroll(page);
    return;
  }
  await expect(sidebar).toBeVisible();
  await expect(sidebar.getByRole("link", { name: "New run" })).toBeVisible();
  await expect(sidebar.getByText(/^Factories/).first()).toBeVisible();
  await expectNewFactoryDialog(page, sidebar);
  await sidebar.getByRole("link", { name: "Add idempotency keys" }).click();
  await page.waitForURL("**/chat?id=task_01j9spec_checkout");

  await page.goto("/");
  await page.getByRole("button", { name: "Hide sidebar" }).click();
  await expect(sidebar).toBeHidden();
  await page.reload();
  await expect(sidebar).toBeHidden();
  await page.getByRole("button", { name: "Show sidebar" }).click();
  await expect(sidebar).toBeVisible();
  await expectNoSidewaysScroll(page);
});

test.describe("with sign-in on", () => {
  test.use({ baseURL: AUTH_URL });

  test("viewers can look but not start or approve", async ({ page, request, consoleErrors }) => {
    await createWaitingTask(
      request,
      { authorization: `Bearer ${OPERATOR_KEY}` },
      title,
      SHARED_FACTORY_ID,
    );
    await signIn(page, VIEWER_KEY);
    await expect(row(page)).toBeVisible();
    await expect(page.getByRole("link", { name: `Open: ${title}` })).toBeVisible();
    await expect(page.getByRole("button", { name: /^Approve: / })).toHaveCount(0);
    await expect(promptBox(page)).toBeHidden();
    await expect(page.getByText("Your account can view runs, but not start or approve them.")).toBeVisible();
    expect(consoleErrors.filter((text) => !text.includes("401"))).toEqual([]);
    consoleErrors.length = 0;
  });
});
