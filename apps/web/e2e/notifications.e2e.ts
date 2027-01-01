import { randomUUID } from "node:crypto";
import {
  expect,
  expectNoSidewaysScroll,
  signIn,
  test,
  useSampleData,
  type Page,
} from "./fixtures";
import { AUTH_URL, OPEN_URL, OPERATOR_KEY, SAM_KEY, SHARED_FACTORY_ID, VIEWER_KEY } from "./servers";

test.describe("Notifications — sample data", () => {
  test.use({ baseURL: OPEN_URL });

  test("renders sample destinations and delivery state", async ({ page }) => {
    await useSampleData(page);
    await page.goto("/settings/notifications");
    await expect(page.getByRole("heading", { name: "Notifications" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Add destination" }).first()).toBeVisible();
    await expect(page.getByText("Coordinator wake", { exact: true })).toBeVisible();
    await expect(page.getByText("Platform gates", { exact: true })).toBeVisible();
    await expect(page.getByText("T3 Code", { exact: true })).toBeVisible();
    await expect(page.getByText("Teams", { exact: true })).toBeVisible();
    await expect(page.getByText("Sample Data Preview")).toBeVisible();
    await expectNoSidewaysScroll(page);

    await page.getByRole("button", { name: "Delivery log" }).first().click();
    const log = page.getByRole("dialog", { name: "Delivery log" });
    await expect(log).toBeVisible();
    await expect(log.getByText("gate_opened").first()).toBeVisible();
    await log.getByRole("button", { name: "Close" }).first().click();
  });
});

test.describe("Notifications — with sign-in on", () => {
  test.use({ baseURL: AUTH_URL });

  test("owner can add a T3 Code destination, edit, test, replay, rotate and delete it", async ({
    page,
  }, testInfo) => {
    const suffix = `${testInfo.project.name}-${testInfo.retry}-${randomUUID().slice(0, 4)}`;
    const name = `Coordinator ${suffix}`;
    const renamed = `${name} edited`;

    await signIn(page, OPERATOR_KEY);
    await page.goto(`/settings/notifications?factory=${SHARED_FACTORY_ID}`);
    await expect(page.getByRole("heading", { name: "Notifications" })).toBeVisible();
    await expect(page.getByTestId("factory-context")).toContainText("E2E Shared Factory");
    await expectNoSidewaysScroll(page);

    await page.getByRole("button", { name: "Add destination" }).first().click();
    const dialog = page.getByRole("dialog", { name: "Add destination" });
    await expect(dialog).toBeVisible();
    await dialog.getByLabel("Destination kind").selectOption("t3code");
    await dialog.getByLabel("Name", { exact: true }).fill(name);
    await dialog.getByLabel("T3 webhook URL").fill("http://127.0.0.1:4392/api/health");
    await expect(dialog.getByLabel("Gate needs answer")).toBeChecked();
    await expect(dialog.getByLabel("Question opened")).toBeChecked();
    await expect(dialog.getByText(/X-DeepFactory-Signature/)).toBeVisible();
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog).toBeHidden({ timeout: 10_000 });

    const secretDialog = page.getByRole("dialog", { name: "Signing secret" });
    await expect(secretDialog).toBeVisible();
    await expect(secretDialog.getByTestId("revealed-secret")).toContainText("whsec_");
    await secretDialog.getByRole("button", { name: "Copy secret" }).click();
    await secretDialog.getByRole("button", { name: "Close" }).first().click();
    await expect(secretDialog).toBeHidden();
    expect(await page.content()).not.toContain("whsec_");

    const row = page.getByRole("listitem").filter({ hasText: name });
    await expect(row).toBeVisible();
    await expect(row.getByText("T3 Code")).toBeVisible();
    await expect(row.getByRole("switch", { name: `Toggle ${name}` })).toHaveAttribute(
      "aria-checked",
      "true",
    );

    // Edit name + events + enabled toggle.
    await row.getByRole("button", { name: "Edit" }).click();
    const editDialog = page.getByRole("dialog", { name: "Edit destination" });
    await editDialog.getByLabel("Name", { exact: true }).fill(renamed);
    await editDialog.getByLabel("Question opened").uncheck();
    await editDialog.getByLabel("Enabled").uncheck();
    await editDialog.getByRole("button", { name: "Save" }).click();
    await expect(editDialog).toBeHidden({ timeout: 10_000 });

    const editedRow = page.getByRole("listitem").filter({ hasText: renamed });
    await expect(editedRow).toBeVisible();
    await expect(editedRow.getByRole("switch", { name: `Toggle ${renamed}` })).toHaveAttribute(
      "aria-checked",
      "false",
    );

    // Send test shows the resulting delivery status inline.
    await editedRow.getByRole("switch", { name: `Toggle ${renamed}` }).click();
    await expect(editedRow.getByRole("switch", { name: `Toggle ${renamed}` })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    await editedRow.getByRole("button", { name: "Send test" }).click();
    await expect(editedRow.getByRole("status")).toContainText(/Test delivery (delivered|failed|dead)/, {
      timeout: 10_000,
    });

    // Delivery log shows the attempt + replay button for failed/dead deliveries.
    await editedRow.getByRole("button", { name: "Delivery log" }).click();
    const log = page.getByRole("dialog", { name: "Delivery log" });
    await expect(log).toBeVisible();
    await expect(log.getByText("notification.test").first()).toBeVisible();
    const replay = log.getByRole("button", { name: "Replay" });
    if ((await replay.count()) > 0) {
      await replay.first().click();
    }
    await log.getByRole("button", { name: "Close" }).first().click();
    await expect(log).toBeHidden();

    // Rotate secret reveals a new secret once.
    await editedRow.getByRole("button", { name: "Rotate secret" }).click();
    const rotateDialog = page.getByRole("dialog", { name: "Signing secret" });
    await expect(rotateDialog).toBeVisible();
    await expect(rotateDialog.getByTestId("revealed-secret")).toContainText("whsec_");
    await rotateDialog.getByRole("button", { name: "Close" }).first().click();

    // Delete removes it.
    await editedRow.getByRole("button", { name: "Delete" }).click();
    await expect(editedRow).toBeHidden({ timeout: 10_000 });
  });

  test("manager sees mutation controls", async ({ page }) => {
    await signIn(page, SAM_KEY);
    await page.goto(`/settings/notifications?factory=${SHARED_FACTORY_ID}`);
    await expect(page.getByRole("heading", { name: "Notifications" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Add destination" }).first()).toBeVisible();
  });

  test("viewer can read the list and delivery log but has no mutation controls", async ({
    page,
    request,
  }, testInfo) => {
    const suffix = `${testInfo.project.name}-${testInfo.retry}-${randomUUID().slice(0, 4)}`;
    const name = `Viewer read ${suffix}`;
    const created = await request.post(`/api/v1/factories/${SHARED_FACTORY_ID}/notifications`, {
      headers: { authorization: `Bearer ${OPERATOR_KEY}`, "content-type": "application/json" },
      data: {
        kind: "generic",
        name,
        url: "https://hooks.example.com/viewer-read",
        events: ["run_updated"],
      },
    });
    expect(created.status(), await created.text()).toBe(201);
    const createdBody = (await created.json()) as { subscription: { id: string } };
    const subscriptionId = createdBody.subscription.id;

    try {
      await signIn(page, VIEWER_KEY);
      await page.goto(`/settings/notifications?factory=${SHARED_FACTORY_ID}`);
      await expect(page.getByRole("heading", { name: "Notifications" })).toBeVisible();
      await expectNoSidewaysScroll(page);

      const row = page.getByRole("listitem").filter({ hasText: name });
      await expect(row).toBeVisible();
      await expect(page.getByRole("button", { name: "Add destination" })).toHaveCount(0);
      await expect(row.getByRole("button", { name: "Edit" })).toHaveCount(0);
      await expect(row.getByRole("button", { name: "Send test" })).toHaveCount(0);
      await expect(row.getByRole("button", { name: "Rotate secret" })).toHaveCount(0);
      await expect(row.getByRole("button", { name: "Delete" })).toHaveCount(0);
      await expect(row.getByRole("switch")).toHaveCount(0);

      await row.getByRole("button", { name: "Delivery log" }).click();
      const log = page.getByRole("dialog", { name: "Delivery log" });
      await expect(log).toBeVisible();
      await expect(log.getByRole("button", { name: "Replay" })).toHaveCount(0);
      await log.getByRole("button", { name: "Close" }).first().click();
    } finally {
      await request.delete(
        `/api/v1/factories/${SHARED_FACTORY_ID}/notifications/${encodeURIComponent(subscriptionId)}`,
        { headers: { authorization: `Bearer ${OPERATOR_KEY}` } },
      );
    }
  });
});
