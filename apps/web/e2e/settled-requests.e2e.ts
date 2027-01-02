import { expect, homeContent, homeRegion, homeRow, reviewHomeApproval, test, useSampleData, type Page } from "./fixtures";

const APPROVAL_TITLE = "Add idempotency keys and webhook retry ledger to checkout payments API";
const FAILED_TITLE = "Harden Stripe invoice.payment_failed webhook deduplication";
const DONE_TITLE = "Bump the storefront base image to Node 22";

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
  await reviewHomeApproval(page, APPROVAL_TITLE);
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


async function openManagerPanel(page: Page, name: "Runs", isMobile: boolean) {
  if (isMobile) {
    await page.getByRole("button", { name: /^Workspace view/ }).click();
    await page.getByRole("menuitemradio", { name: "Advanced", exact: true }).click();
    const addPanel = page.getByRole("button", { name: "Add panel" });
    if (!(await addPanel.isVisible())) {
      await page.getByRole("button", { name: "Open panels" }).click();
      await expect(addPanel).toBeVisible();
    }
  }
  const tab = page.getByRole("tab", { name: new RegExp(`^${name}`) });
  if ((await tab.count()) > 0 && (await tab.first().isVisible())) {
    await tab.first().click();
    return;
  }
  await page.getByRole("button", { name: "Add panel" }).click();
  await page.getByRole("menuitem", { name, exact: true }).click();
  await expect(page.getByRole("tab", { name: new RegExp(`^${name}`) })).toBeVisible();
}

test("settling a Done row hides it, Undo restores it, and swipe works", async ({ page }) => {
  test.setTimeout(60_000);
  await useSampleData(page);
  await page.goto("/");

  await expect(homeRegion(page, "Done")).toContainText(DONE_TITLE);
  await expect(homeRegion(page, "Needs you").getByRole("listitem")).toHaveCount(3);

  await homeRegion(page, "Done")
    .getByRole("button", { name: `Settle: ${DONE_TITLE}` })
    .click();
  await expect(homeRegion(page, "Done")).toHaveCount(0);
  await expect(homeRegion(page, "Needs you")).toContainText(APPROVAL_TITLE);
  await expect(homeRegion(page, "Needs you").getByRole("listitem")).toHaveCount(3);
  const notice = page.getByRole("status").filter({ hasText: "Settled" });
  await expect(notice).toContainText(DONE_TITLE);
  await notice.getByRole("button", { name: "Undo" }).click();
  await expect(homeRegion(page, "Done")).toContainText(DONE_TITLE);

  const row = homeRow(page, DONE_TITLE);
  await expect(row).toBeVisible();
  await row.scrollIntoViewIfNeeded();
  const box = await row.boundingBox();
  expect(box).toBeTruthy();
  const y = box!.y + box!.height / 2;
  await page.mouse.move(box!.x + box!.width / 2, y);
  await page.mouse.down();
  await page.mouse.move(box!.x + box!.width / 2 + 120, y, { steps: 8 });
  await page.mouse.up();

  await expect(homeRegion(page, "Done")).toHaveCount(0);
  const swipedNotice = page.getByRole("status").filter({ hasText: "Settled" });
  await expect(swipedNotice).toContainText(DONE_TITLE);
  await swipedNotice.getByRole("button", { name: "Undo" }).click();
  await expect(homeRegion(page, "Done")).toContainText(DONE_TITLE);
});

test("Show settled counts settled Done and Needs you rows, keeps approvals, and Un-settle restores", async ({
  page,
  isMobile,
}) => {
  test.setTimeout(60_000);
  await useSampleData(page);
  await page.goto("/");

  await homeRegion(page, "Needs you")
    .getByRole("button", { name: `Settle: ${APPROVAL_TITLE}` })
    .click();
  await expect(homeRegion(page, "Needs you").getByRole("listitem")).toHaveCount(2);
  await expect(homeRegion(page, "Needs you")).not.toContainText(APPROVAL_TITLE);

  await openMobileSidebar(page, isMobile);
  const sidebar = sidebarNav(page);
  await expect(sidebar.getByRole("link", { name: DONE_TITLE })).toBeVisible();
  await sidebar.getByRole("button", { name: `Settle: ${DONE_TITLE}` }).click();
  await expect(sidebar.getByRole("link", { name: DONE_TITLE })).toHaveCount(0);
  await expect(settledToggle(page)).toHaveText(/Show settled \(2\)/);
  await expect(settledToggle(page)).toHaveAttribute("aria-pressed", "false");
  await settledToggle(page).click();
  await expect(settledToggle(page)).toHaveText(/Hide settled \(2\)/);
  await closeMobileSidebar(page, isMobile);

  const settledSection = homeRegion(page, "Settled");
  await expect(settledSection).toContainText(APPROVAL_TITLE);
  await expect(settledSection).toContainText(DONE_TITLE);
  await expect(homeRegion(page, "Done")).toHaveCount(0);
  await expect(homeRegion(page, "Needs you").getByRole("listitem")).toHaveCount(2);
  const settledDoneRow = homeRow(page, DONE_TITLE);
  await expect(settledDoneRow.getByText("Settled", { exact: true })).toHaveCount(1);
  await reviewHomeApproval(page, APPROVAL_TITLE);
  await expect(
    settledSection.getByRole("button", { name: `Approve: ${APPROVAL_TITLE}` }),
  ).toBeVisible();

  await settledDoneRow.getByRole("button", { name: `Un-settle: ${DONE_TITLE}` }).click();
  await expect(homeRegion(page, "Settled")).not.toContainText(DONE_TITLE);
  await expect(homeRegion(page, "Done")).toContainText(DONE_TITLE);
  await expect(homeRegion(page, "Settled")).toContainText(APPROVAL_TITLE);
  await openMobileSidebar(page, isMobile);
  await expect(settledToggle(page)).toHaveText(/Hide settled \(1\)/);
  await closeMobileSidebar(page, isMobile);

  await homeRegion(page, "Settled")
    .getByRole("button", { name: `Un-settle: ${APPROVAL_TITLE}` })
    .click();
  await expect(homeRegion(page, "Needs you")).toContainText(APPROVAL_TITLE);
  await expect(homeRegion(page, "Needs you").getByRole("listitem")).toHaveCount(3);
  await expect(homeRegion(page, "Settled")).toHaveCount(0);
  await openMobileSidebar(page, isMobile);
  await expect(settledToggle(page)).toHaveCount(0);
  await closeMobileSidebar(page, isMobile);
});

test("settling a done run in the Factory Manager runs panel hides it and Show settled restores it", async ({
  page,
  isMobile,
}) => {
  test.setTimeout(60_000);
  await useSampleData(page);
  await page.goto("/manager?id=ws-sample-storefront");
  await openManagerPanel(page, "Runs", isMobile);
  const runsPanel = page.getByRole("tabpanel", { name: "Factory runs panel" });
  const done = runsPanel.getByRole("region", { name: "Done" });
  await expect(done).toContainText(DONE_TITLE);
  await done.getByRole("button", { name: `Settle: ${DONE_TITLE}` }).click();
  await expect(runsPanel.getByRole("region", { name: "Done" })).toHaveCount(0);
  await expect(runsPanel.getByRole("status")).toContainText(DONE_TITLE);
  const toggle = runsPanel.getByRole("button", { name: /settled/ });
  await expect(toggle).toContainText("(1)");
  await toggle.click();
  const settled = runsPanel.getByRole("region", { name: "Settled" });
  await expect(settled).toContainText(DONE_TITLE);
  await settled.getByRole("button", { name: `Un-settle: ${DONE_TITLE}` }).click();
  await expect(runsPanel.getByRole("region", { name: "Settled" })).toHaveCount(0);
  await expect(runsPanel.getByRole("region", { name: "Done" })).toContainText(DONE_TITLE);
});
