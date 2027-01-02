import { expect, homeContent, homeRegion, homeRow, test, useSampleData, type Page } from "./fixtures";

const APPROVAL_TITLE = "Add idempotency keys and webhook retry ledger to checkout payments API";
const FAILED_TITLE = "Harden Stripe invoice.payment_failed webhook deduplication";
const DONE_TITLE = "Bump the storefront base image to Node 22";
const WORKING_TITLE = "Generate OpenAPI 3.1 client types from payments-api schema";

const sidebarNav = (page: Page) => page.getByRole("navigation", { name: "Runs" });
const sidebarGroup = (page: Page, name: "Pinned" | "Needs you" | "Settled" | "Working" | "Done") =>
  sidebarNav(page).getByRole("group", { name: new RegExp(`^${name}`) });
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

async function swipe(page: Page, target: ReturnType<Page["locator"]>, direction: "left" | "right") {
  await target.scrollIntoViewIfNeeded();
  const box = await target.boundingBox();
  expect(box).toBeTruthy();
  const x = box!.x + box!.width / 2;
  const y = box!.y + box!.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + (direction === "right" ? 120 : -120), y, { steps: 8 });
  await page.mouse.up();
}

const notice = (page: Page, text: string) =>
  page.getByRole("status").filter({ hasText: text });

test("swiping right in the sidebar pins a request under Pinned, keeps approvals, persists, and swiping right again unpins", async ({
  page,
  isMobile,
}) => {
  test.setTimeout(60_000);
  await useSampleData(page);
  await page.goto("/");
  await openMobileSidebar(page, isMobile);

  const needsYou = sidebarGroup(page, "Needs you");
  await expect(needsYou.getByRole("link", { name: APPROVAL_TITLE })).toBeVisible();
  await expect(sidebarGroup(page, "Pinned")).toHaveCount(0);

  await swipe(page, needsYou.getByRole("link", { name: APPROVAL_TITLE }), "right");

  const pinned = sidebarGroup(page, "Pinned");
  await expect(pinned.getByRole("link", { name: APPROVAL_TITLE })).toBeVisible();
  await expect(needsYou.getByRole("link", { name: APPROVAL_TITLE })).toHaveCount(0);
  await expect(notice(page, `Pinned “${APPROVAL_TITLE}”`)).toBeVisible();
  // Pinning is independent of settling: nothing was settled.
  await expect(settledToggle(page)).toHaveCount(0);
  // Pinned sits above Needs you, directly below Factories.
  const pinnedBox = await pinned.boundingBox();
  const needsBox = await needsYou.boundingBox();
  expect(pinnedBox!.y).toBeLessThan(needsBox!.y);

  // The approval link and its current state stay reachable from the pinned row.
  const pinnedLink = pinned.getByRole("link", { name: APPROVAL_TITLE });
  await expect(pinnedLink).toContainText(/needs approval/i);
  await expect(pinned.getByRole("button", { name: `Unpin: ${APPROVAL_TITLE}` })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  // Pinning never changes the home list.
  await closeMobileSidebar(page, isMobile);
  await expect(homeRegion(page, "Needs you")).toContainText(APPROVAL_TITLE);

  await page.reload();
  await openMobileSidebar(page, isMobile);
  const reloadedPinned = sidebarGroup(page, "Pinned");
  await expect(reloadedPinned.getByRole("link", { name: APPROVAL_TITLE })).toBeVisible();
  await expect(
    sidebarGroup(page, "Needs you").getByRole("link", { name: APPROVAL_TITLE }),
  ).toHaveCount(0);

  await swipe(page, reloadedPinned.getByRole("link", { name: APPROVAL_TITLE }), "right");
  await expect(sidebarGroup(page, "Pinned")).toHaveCount(0);
  await expect(
    sidebarGroup(page, "Needs you").getByRole("link", { name: APPROVAL_TITLE }),
  ).toBeVisible();
  await expect(notice(page, `Unpinned “${APPROVAL_TITLE}”`)).toBeVisible();
});

test("swiping left in the sidebar still settles without pinning, and left-swiping a settled row un-settles it", async ({
  page,
  isMobile,
}) => {
  test.setTimeout(60_000);
  await useSampleData(page);
  await page.goto("/");
  await openMobileSidebar(page, isMobile);

  const failed = sidebarGroup(page, "Needs you").getByRole("link", { name: FAILED_TITLE });
  await expect(failed).toBeVisible();
  await swipe(page, failed, "left");

  await expect(sidebarGroup(page, "Pinned")).toHaveCount(0);
  await expect(sidebarNav(page).getByRole("link", { name: FAILED_TITLE })).toHaveCount(0);
  await expect(settledToggle(page)).toHaveText(/Show settled \(1\)/);
  await expect(notice(page, `Settled “${FAILED_TITLE}”`)).toBeVisible();
  await closeMobileSidebar(page, isMobile);
  await expect(homeRegion(page, "Needs you")).not.toContainText(FAILED_TITLE);

  await openMobileSidebar(page, isMobile);
  await settledToggle(page).click();
  const settled = sidebarGroup(page, "Settled");
  await expect(settled.getByRole("link", { name: FAILED_TITLE })).toBeVisible();
  await swipe(page, settled.getByRole("link", { name: FAILED_TITLE }), "left");

  await expect(sidebarGroup(page, "Settled")).toHaveCount(0);
  await expect(sidebarGroup(page, "Pinned")).toHaveCount(0);
  await expect(
    sidebarGroup(page, "Needs you").getByRole("link", { name: FAILED_TITLE }),
  ).toBeVisible();
});

test("the Pin and Unpin buttons move a Working row into Pinned and back, and Undo reverses a pin", async ({
  page,
  isMobile,
}) => {
  test.setTimeout(60_000);
  await useSampleData(page);
  await page.goto("/");
  await openMobileSidebar(page, isMobile);

  const working = sidebarGroup(page, "Working");
  await expect(working.getByRole("link", { name: WORKING_TITLE })).toBeVisible();
  await working.getByRole("button", { name: `Pin: ${WORKING_TITLE}` }).click();

  const pinned = sidebarGroup(page, "Pinned");
  await expect(pinned.getByRole("link", { name: WORKING_TITLE })).toBeVisible();
  await expect(working.getByRole("link", { name: WORKING_TITLE })).toHaveCount(0);

  const pinNotice = notice(page, `Pinned “${WORKING_TITLE}”`);
  await expect(pinNotice).toBeVisible();
  await pinNotice.getByRole("button", { name: "Undo" }).click();
  await expect(sidebarGroup(page, "Pinned")).toHaveCount(0);
  await expect(working.getByRole("link", { name: WORKING_TITLE })).toBeVisible();

  await working.getByRole("button", { name: `Pin: ${WORKING_TITLE}` }).click();
  await expect(pinned.getByRole("button", { name: `Unpin: ${WORKING_TITLE}` })).toBeVisible();
  await pinned.getByRole("button", { name: `Unpin: ${WORKING_TITLE}` }).click();
  await expect(sidebarGroup(page, "Pinned")).toHaveCount(0);
  await expect(working.getByRole("link", { name: WORKING_TITLE })).toBeVisible();
});

test("a pinned row that is settled stays under Show settled and returns to Pinned when un-settled", async ({
  page,
  isMobile,
}) => {
  test.setTimeout(60_000);
  await useSampleData(page);
  await page.goto("/");
  await openMobileSidebar(page, isMobile);

  const done = sidebarGroup(page, "Done");
  await expect(done.getByRole("link", { name: DONE_TITLE })).toBeVisible();
  await done.getByRole("button", { name: `Pin: ${DONE_TITLE}` }).click();

  const pinned = sidebarGroup(page, "Pinned");
  await expect(pinned.getByRole("link", { name: DONE_TITLE })).toBeVisible();
  await expect(done.getByRole("link", { name: DONE_TITLE })).toHaveCount(0);

  // Settling a pinned row hides it under Show settled instead of leaving it in Pinned.
  await swipe(page, pinned.getByRole("link", { name: DONE_TITLE }), "left");
  await expect(sidebarGroup(page, "Pinned")).toHaveCount(0);
  await expect(sidebarGroup(page, "Settled")).toHaveCount(0);
  await expect(settledToggle(page)).toHaveText(/Show settled \(1\)/);

  await settledToggle(page).click();
  const settled = sidebarGroup(page, "Settled");
  await expect(settled.getByRole("link", { name: DONE_TITLE })).toBeVisible();
  // The pin is remembered while the row is settled.
  await expect(settled.getByRole("button", { name: `Unpin: ${DONE_TITLE}` })).toHaveAttribute(
    "aria-pressed",
    "true",
  );

  // Un-settling a pinned row returns it to the Pinned group, not Done.
  await swipe(page, settled.getByRole("link", { name: DONE_TITLE }), "left");
  await expect(sidebarGroup(page, "Settled")).toHaveCount(0);
  const pinnedAgain = sidebarGroup(page, "Pinned");
  await expect(pinnedAgain.getByRole("link", { name: DONE_TITLE })).toBeVisible();
  await expect(done.getByRole("link", { name: DONE_TITLE })).toHaveCount(0);

  await pinnedAgain.getByRole("button", { name: `Unpin: ${DONE_TITLE}` }).click();
  await expect(sidebarGroup(page, "Pinned")).toHaveCount(0);
  await expect(done.getByRole("link", { name: DONE_TITLE })).toBeVisible();
});

test("the home list keeps swipe-to-settle and has no Pin controls", async ({ page }) => {
  test.setTimeout(60_000);
  await useSampleData(page);
  await page.goto("/");

  await expect(homeContent(page).getByRole("button", { name: /^(Pin|Unpin):/ })).toHaveCount(0);
  const row = homeRow(page, FAILED_TITLE);
  await expect(row).toBeVisible();
  await swipe(page, row, "right");

  await expect(homeRegion(page, "Needs you")).not.toContainText(FAILED_TITLE);
  await expect(notice(page, "Settled")).toContainText(FAILED_TITLE);
  await expect(sidebarGroup(page, "Pinned")).toHaveCount(0);
});

test("the Factory Manager sidebar pins requests too", async ({ page, isMobile }) => {
  test.setTimeout(60_000);
  await useSampleData(page);
  await page.goto("/manager?id=ws-sample-storefront");
  await openMobileSidebar(page, isMobile);
  await expect(sidebarGroup(page, "Needs you")).toBeVisible();
  await sidebarNav(page).getByRole("button", { name: `Pin: ${APPROVAL_TITLE}` }).click();
  await expect(
    sidebarGroup(page, "Pinned").getByRole("link", { name: APPROVAL_TITLE }),
  ).toBeVisible();
});

test("pinning syncs across open tabs", async ({ context, page, isMobile }) => {
  test.setTimeout(60_000);
  await useSampleData(page);
  await page.goto("/");
  await openMobileSidebar(page, isMobile);

  const other = await context.newPage();
  await useSampleData(other);
  await other.goto("/");
  await openMobileSidebar(other, isMobile);

  await sidebarNav(page).getByRole("button", { name: `Pin: ${DONE_TITLE}` }).click();
  await expect(
    sidebarGroup(other, "Pinned").getByRole("link", { name: DONE_TITLE }),
  ).toBeVisible();
  await other.close();
});
