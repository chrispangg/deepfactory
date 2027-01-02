import { expect, expectNoSidewaysScroll, type Page, test } from "./fixtures";

const repo = { codeForge: "github", owner: "acme", name: "shop" };
const at = { repo, branch: "trunk", commit: "0123456789abcdef" };

/**
 * These servers run agents without Docker, where a repo can't bring its own factory. So the page is
 * told that it can, and what the server found in each repo.
 */
async function answerChecks(page: Page, find: (baseBranch?: string) => object) {
  await page.route("**/api/health", async (route) => {
    const response = await route.fetch();
    const health = (await response.json()) as { runtime: object };
    await route.fulfill({
      response,
      json: { ...health, runtime: { ...health.runtime, repoFactories: true } },
    });
  });
  await page.route("**/api/v1/repo-factory/check", (route) => {
    const { repo: asked } = route.request().postDataJSON() as { repo: { baseBranch?: string } };
    return route.fulfill({ json: find(asked.baseBranch) });
  });
}

async function chooseRepo(page: Page) {
  await page.goto("/?new=1");
  await page.getByRole("textbox", { name: "What needs doing?" }).fill("Add saved carts");
  await page.getByLabel("Repository", { exact: true }).selectOption("other");
  await page.getByLabel("GitHub repository or clone URL").fill("acme/shop");
}

const startButton = (page: Page) => page.getByRole("button", { name: "Start run" });

/** Catches the start, so nothing really runs. */
async function readStart(page: Page, path: string): Promise<unknown> {
  const isPath = (url: URL) => url.pathname === path;
  await page.route(isPath, (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 400, json: { error: "Stopped by the test." } })
      : route.fallback(),
  );
  const sent = page.waitForRequest(
    (request) => request.method() === "POST" && isPath(new URL(request.url())),
  );
  await startButton(page).click();
  return (await sent).postDataJSON();
}

test("a server that can't keep sandboxes off private addresses says why", async ({ page }) => {
  await chooseRepo(page);
  await expect(page.getByText("This run uses the server's factory.")).toContainText(
    "only when the sandbox provider enforces network policy",
  );
  await expectNoSidewaysScroll(page);
  await expect(startButton(page)).toBeEnabled();
  await page.getByLabel("Repository", { exact: true }).selectOption({ index: 0 });
  await expect(page.getByText("This run uses the server's factory.")).toBeHidden();
});

test("a repo's own factory fills the choices, shows its Blueprint and runs", async ({
  page,
  request,
  consoleErrors,
}) => {
  const { factory, blueprintGraph } = await (await request.get("/api/factory")).json();
  const [worker] = Object.values(factory.workers);
  await answerChecks(page, () => ({
    kind: "ok",
    ...at,
    factory: { ...factory, workers: { "shop-builder": worker } },
    blueprintGraph,
    notices: ["Hooks don't run here."],
  }));
  await chooseRepo(page);

  await page.getByText("Blueprint", { exact: true }).click();
  await expect(page.getByText("This repo's Blueprint goes through Triage")).toBeVisible();
  await expect(page.getByLabel("Start from branch")).toHaveAttribute("placeholder", "trunk");
  await page.getByText("1 note about this factory").click();
  await expect(page.getByText("Hooks don't run here.")).toBeVisible();
  await expectNoSidewaysScroll(page);

  await page.getByRole("button", { name: "See it" }).click();
  const dialog = page.getByRole("dialog", { name: "The Blueprint in acme/shop" });
  await expect(dialog.getByText("From trunk at 0123456")).toBeVisible();
  await expect(dialog.getByRole("group", { name: "Blueprint graph" })).toBeVisible();
  await page.keyboard.press("Escape");

  expect(await readStart(page, "/api/v1/runs")).toMatchObject({
    kind: "blueprint",
    repo: { owner: "acme", name: "shop" },
    factory: "repo",
  });

  await page.getByText("One agent", { exact: true }).click();
  await page.getByRole("button", { name: "Options" }).click();
  await page.getByLabel("Worker").selectOption("shop-builder");
  expect(await readStart(page, "/api/v1/runs")).toMatchObject({
    worker: "shop-builder",
    factory: "repo",
  });

  // The server's factory has no such worker.
  await page.getByLabel("Repository", { exact: true }).selectOption({ index: 0 });
  await expect(page.getByLabel("Worker")).toHaveValue("");
  expect(consoleErrors.filter((text) => !text.includes("400"))).toEqual([]);
  consoleErrors.length = 0;
});

test("a factory that can't run says why, and can be fixed or passed over", async ({
  page,
  consoleErrors,
}) => {
  let found: object = {
    kind: "invalid",
    ...at,
    problems: ["Runner \"big\" asks for 64 vCPUs. The most here is 2."],
  };
  await answerChecks(page, () => found);
  await chooseRepo(page);
  await expect(page.getByText("asks for 64 vCPUs")).toBeVisible();
  await expect(startButton(page)).toBeDisabled();

  await page.getByRole("button", { name: "Use the server's factory for this run" }).click();
  await expect(page.getByText("This run uses the server's factory.")).toBeVisible();
  expect(await readStart(page, "/api/v1/runs")).toMatchObject({ factory: "server" });

  await page.reload();
  await chooseRepo(page);
  await expect(startButton(page)).toBeDisabled();
  await expect(page.getByText("asks for 64 vCPUs")).toBeVisible();
  found = { kind: "none", ...at };
  await page.getByRole("button", { name: "Check again" }).click();
  await expect(page.getByText("This repo has no factory of its own")).toBeVisible();
  await expect(startButton(page)).toBeEnabled();
  expect(consoleErrors.filter((text) => !text.includes("400"))).toEqual([]);
  consoleErrors.length = 0;
});

test("a branch that doesn't exist stops the start", async ({ page }) => {
  await answerChecks(page, (branch) =>
    branch ? { kind: "no-branch", repo, branch } : { kind: "none", ...at },
  );
  await chooseRepo(page);
  await expect(startButton(page)).toBeEnabled();
  await page.getByLabel("Start from branch").fill("gone");
  await expect(page.getByText("This repo has no branch called gone.")).toBeVisible();
  await expect(startButton(page)).toBeDisabled();
  await page.getByLabel("GitHub repository or clone URL").fill("acme/other");
  await expect(page.getByLabel("Start from branch")).toHaveValue("");
  await expect(startButton(page)).toBeEnabled();
});
