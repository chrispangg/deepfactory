import { expect, homeContent, homeRegion, homeRow, test, useSampleData, type Page } from "./fixtures";

const APPROVAL_TITLE = "Add idempotency keys and webhook retry ledger to checkout payments API";
const FAILED_TITLE = "Harden Stripe invoice.payment_failed webhook deduplication";

const sidebarNav = (page: Page) => page.getByRole("navigation", { name: "Runs" });
const settledToggle = (page: Page) => sidebarNav(page).getByRole("button", { name: /settled \(\d+\)/ });

async function openMobileSidebar(page: Page, isMobile: boolean) {
  if (isMobile) {
    await page.getByRole("button", { name: "Show runs sidebar" }).click();
  }
  await expect(sidebarNav(page)).toBeVisible();
}

async function closeMobileSidebar(page: Page, isMobile: boolean) {
  if (!isMobile) return;
  await page.getByRole("button", { name: "Hide sidebar" }).click();
  await expect(sidebarNav(page)).toBeHidden();
}

test("settling via the row button hides it, Show settled keeps approvals reachable, and un-settle restores it", async ({
  page,
  isMobile,
}) => {
  test.setTimeout(60_000);
  await useSampleData(page);
  await page.goto("/");

  const needsYou = homeRegion(page, "Needs you");
  await expect(needsYou.getByRole("listitem")).toHaveCount(3);
  await expect(needsYou).toContainText(APPROVAL_TITLE);

  if (!isMobile) {
    await expect(sidebarNav(page).getByRole("link", { name: APPROVAL_TITLE })).toBeVisible();
  }

  await needsYou.getByRole("button", { name: `Settle: ${APPROVAL_TITLE}` }).click();
  await expect(homeRegion(page, "Needs you").getByRole("listitem")).toHaveCount(2);
  await expect(homeRegion(page, "Needs you")).not.toContainText(APPROVAL_TITLE);
  await expect(page.getByRole("status").filter({ hasText: "Settled" })).toContainText(APPROVAL_TITLE);

  await openMobileSidebar(page, isMobile);
  const sidebar = sidebarNav(page);
  await expect(sidebar.getByRole("link", { name: APPROVAL_TITLE })).toHaveCount(0);
  await expect(settledToggle(page)).toBeVisible();
  await expect(settledToggle(page)).toHaveText(/Show settled \(1\)/);
  await expect(settledToggle(page)).toHaveAttribute("aria-pressed", "false");
  // The toggle lives only at the bottom of the sidebar, not in the home content.
  await expect(homeContent(page).getByRole("button", { name: /settled \(/ })).toHaveCount(0);
  await settledToggle(page).click();

  const hide = settledToggle(page);
  await expect(hide).toHaveText(/Hide settled \(1\)/);
  await expect(hide).toHaveAttribute("aria-pressed", "true");
  await closeMobileSidebar(page, isMobile);

  const settledSection = homeRegion(page, "Settled");
  await expect(settledSection).toContainText(APPROVAL_TITLE);
  // A settled approval stays visible and answerable while Show settled is on.
  await expect(settledSection.getByRole("button", { name: `Approve: ${APPROVAL_TITLE}` })).toBeVisible();

  await settledSection.getByRole("button", { name: `Un-settle: ${APPROVAL_TITLE}` }).click();
  await expect(homeRegion(page, "Settled")).toHaveCount(0);
  await expect(homeRegion(page, "Needs you")).toContainText(APPROVAL_TITLE);
  await expect(homeRegion(page, "Needs you").getByRole("listitem")).toHaveCount(3);
  await expect(homeContent(page).getByRole("button", { name: /settled \(/ })).toHaveCount(0);

  await openMobileSidebar(page, isMobile);
  await expect(settledToggle(page)).toHaveCount(0);

  if (!isMobile) {
    // Settling from the sidebar updates the home list through the shared store.
    await sidebarNav(page).getByRole("button", { name: `Settle: ${APPROVAL_TITLE}` }).click();
    await expect(homeRegion(page, "Needs you")).not.toContainText(APPROVAL_TITLE);
    await expect(settledToggle(page)).toBeVisible();
    await expect(homeRegion(page, "Settled")).toContainText(APPROVAL_TITLE);
  } else {
    await closeMobileSidebar(page, isMobile);
  }
});

test("search finds settled matches and offers Show settled in the sidebar", async ({
  page,
  isMobile,
}) => {
  await useSampleData(page);
  await page.goto("/");
  await homeRegion(page, "Needs you")
    .getByRole("button", { name: `Settle: ${APPROVAL_TITLE}` })
    .click();
  await page.goto(`/?${new URLSearchParams({ q: "idempotency keys" }).toString()}`);
  await expect(homeRegion(page, "Needs you")).toHaveCount(0);
  await expect(page.getByText(/All runs matching .*idempotency keys.* are settled/)).toBeVisible();
  await expect(page.getByText(/Turn on Show settled at the bottom of the sidebar/)).toBeVisible();
  await expect(homeContent(page).getByRole("button", { name: /settled \(/ })).toHaveCount(0);
  await openMobileSidebar(page, isMobile);
  await settledToggle(page).click();
  await closeMobileSidebar(page, isMobile);
  await expect(homeRegion(page, "Settled")).toContainText(APPROVAL_TITLE);
});

test("swiping a row horizontally settles it and Undo brings it back", async ({ page }) => {
  test.setTimeout(60_000);
  await useSampleData(page);
  await page.goto("/");

  const row = homeRow(page, FAILED_TITLE);
  await expect(row).toBeVisible();
  await row.scrollIntoViewIfNeeded();
  const box = await row.boundingBox();
  expect(box).toBeTruthy();
  const y = box!.y + box!.height / 2;
  await page.mouse.move(box!.x + box!.width / 2, y);
  await page.mouse.down();
  await page.mouse.move(box!.x + box!.width / 2 + 120, y, { steps: 8 });
  await page.mouse.up();

  await expect(homeRegion(page, "Needs you")).not.toContainText(FAILED_TITLE);
  const notice = page.getByRole("status").filter({ hasText: "Settled" });
  await expect(notice).toContainText(FAILED_TITLE);
  await notice.getByRole("button", { name: "Undo" }).click();
  await expect(homeRegion(page, "Needs you")).toContainText(FAILED_TITLE);
});

test("a settled request resurfaces in Needs you when its timestamp changes", async ({
  page,
  request,
  isMobile,
}, testInfo) => {
  const title = `Settle resurface ${testInfo.project.name}-${testInfo.testId.slice(-6)}-${testInfo.retry}`;
  const created = await request.post("/api/tasks", { data: { prompt: title } });
  const { task, openGate } = (await created.json()) as {
    task: { id: string };
    openGate?: { id: string };
  };
  expect(openGate, "the sample factory pauses schema changes for approval").toBeTruthy();

  await page.goto(`/?${new URLSearchParams({ q: title }).toString()}`);
  await expect(homeRow(page, title)).toBeVisible();
  const needsYou = homeRegion(page, "Needs you");
  await needsYou.getByRole("button", { name: `Settle: ${title}` }).click();
  await expect(homeRegion(page, "Needs you")).toHaveCount(0);
  await expect(homeContent(page).getByRole("button", { name: /settled \(/ })).toHaveCount(0);
  await openMobileSidebar(page, isMobile);
  await expect(settledToggle(page)).toBeVisible();
  await closeMobileSidebar(page, isMobile);

  let shiftTimestamp = false;
  await page.route("**/api/gates", async (route) => {
    if (!shiftTimestamp) return route.continue();
    const response = await route.fetch();
    const json = (await response.json()) as {
      gates?: Array<{ gate?: { blueprintRunId: string; createdAt: string } }>;
    };
    json.gates = (json.gates ?? []).map((item) =>
      item.gate?.blueprintRunId === task.id
        ? {
            ...item,
            gate: {
              ...item.gate,
              createdAt: new Date(Date.parse(item.gate.createdAt) + 60_000).toISOString(),
            },
          }
        : item,
    );
    await route.fulfill({
      status: response.status(),
      contentType: "application/json",
      body: JSON.stringify(json),
    });
  });
  shiftTimestamp = true;
  await page.reload();

  await expect(homeRegion(page, "Needs you")).toContainText(title);
  await expect(homeContent(page).getByRole("button", { name: /settled \(/ })).toHaveCount(0);
  await openMobileSidebar(page, isMobile);
  await expect(settledToggle(page)).toHaveCount(0);
  await closeMobileSidebar(page, isMobile);
});
