import type { APIRequestContext } from "@playwright/test";
import {
  expect,
  expectNoSidewaysScroll,
  signIn,
  test,
  useSampleData,
  type Page,
} from "./fixtures";
import { ADMIN_KEY, AUTH_URL, OPERATOR_KEY, SHARED_FACTORY_ID, SAM_KEY, VIEWER_KEY } from "./servers";

async function deleteAllNotifications(request: APIRequestContext, name: string) {
  const res = await request.get(`/api/v1/factories/${SHARED_FACTORY_ID}/notifications`, {
    headers: { authorization: `Bearer ${OPERATOR_KEY}` },
  });
  if (!res.ok()) return;
  const body = (await res.json()) as { subscriptions: Array<{ id: string; name: string }> };
  for (const subscription of body.subscriptions ?? []) {
    if (!subscription.name.includes(name)) continue;
    await request.delete(
      `/api/v1/factories/${SHARED_FACTORY_ID}/notifications/${encodeURIComponent(subscription.id)}`,
      { headers: { authorization: `Bearer ${OPERATOR_KEY}` } },
    );
  }
}

test.describe("Audit — sample data", () => {
  test.use({ baseURL: "http://127.0.0.1:4391" });

  test("renders sample audit events with filters, metadata and scope switches", async ({ page }) => {
    await useSampleData(page);
    await page.goto("/settings/audit?factory=ws-sample-storefront");
    await expect(page.getByRole("heading", { name: "Audit" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Audit" })).toBeVisible();
    await expect(page.getByText("Sample Data Preview")).toBeVisible();
    await expect(page.getByTestId("factory-context")).toContainText("storefront");

    const list = page.getByRole("list", { name: "Audit events" });
    await expect(list).toBeVisible();
    await expect(list.getByText("notification.subscription_created")).toBeVisible();
    await expect(list.getByText("Ada Lovelace <ada@example.com>").first()).toBeVisible();
    await expect(list.getByText("factory: ws-sample-storefront").first()).toBeVisible();

    // Expand metadata details and ensure sensitive fields are not rendered.
    await page.getByRole("button", { name: /Show metadata for notification.subscription_created/ }).click();
    await expect(page.getByText("hasSecret")).toBeVisible();
    await expect(page.getByText(/whsec_/)).toHaveCount(0);

    // Filter by action and actor.
    await page.getByLabel("Action filter").selectOption("gate.");
    await page.getByRole("button", { name: "Apply" }).click();
    await expect(list.getByText("gate.answered")).toBeVisible();
    await expect(list.getByText("notification.subscription_created")).toHaveCount(0);
    await page.getByRole("button", { name: "Reset" }).click();
    await expect(list.getByText("notification.subscription_created")).toBeVisible();

    // Organization scope excludes Factory-scoped events but shows org settings events.
    await page.getByRole("button", { name: "Organization" }).click();
    await expect(page.getByTestId("factory-context")).toContainText("Acme Engineering");
    await expect(list.getByText("organization.factory_definition_updated")).toBeVisible();
    await expect(list.getByText("gate.answered")).toHaveCount(0);

    // Instance scope shows admin/security metadata events.
    await page.getByRole("button", { name: "Instance" }).click();
    await expect(page.getByTestId("factory-context")).toContainText("Instance admin");
    await expect(list.getByText("user.role_changed")).toBeVisible();
    await expect(list.getByText("provider.credential_set")).toBeVisible();
    await expectNoSidewaysScroll(page);
  });
});

test.describe("Audit — with sign-in on", () => {
  test.use({ baseURL: AUTH_URL });

  test("Factory owner reads live audit events with filters and metadata", async ({ page, request }) => {
    const name = `Audit live ${Date.now()}`;
    const created = await request.post(`/api/v1/factories/${SHARED_FACTORY_ID}/notifications`, {
      headers: { authorization: `Bearer ${OPERATOR_KEY}`, "content-type": "application/json" },
      data: { kind: "generic", name, url: "https://hooks.example.com/audit-e2e", events: ["run_updated"] },
    });
    expect(created.status(), await created.text()).toBe(201);

    try {
      await signIn(page, OPERATOR_KEY);
      await page.goto(`/settings/audit?factory=${SHARED_FACTORY_ID}`);
      await expect(page.getByRole("heading", { name: "Audit" })).toBeVisible();
      await expect(page.getByTestId("factory-context")).toContainText("E2E Shared Factory");
      await expect(page.getByRole("link", { name: "Audit" })).toBeVisible();
      await expectNoSidewaysScroll(page);

      const list = page.getByRole("list", { name: "Audit events" });
      await expect(list.getByText("notification.subscription_created").first()).toBeVisible({
        timeout: 10_000,
      });
      const row = list.getByRole("listitem").filter({ hasText: "notification.subscription_created" }).first();
      await expect(row.getByText("omar <omar@example.com>")).toBeVisible();
      await row.getByRole("button", { name: /Show metadata/ }).click();
      await expect(row.getByText(/Audit live/)).toBeVisible();
      const html = await page.content();
      expect(html).not.toContain("whsec_");

      await page.getByLabel("Action filter").selectOption("notification.");
      await page.getByLabel("Actor filter").fill("omar");
      await page.getByRole("button", { name: "Apply" }).click();
      await expect(list.getByText("notification.subscription_created").first()).toBeVisible();
      await expect(list.getByText("factory.created")).toHaveCount(0);
    } finally {
      await deleteAllNotifications(request, name);
    }
  });

  test("Factory manager and viewer see the owner/approver access notice", async ({ page }) => {
    for (const key of [SAM_KEY, VIEWER_KEY]) {
      await signIn(page, key);
      await page.goto(`/settings/audit?factory=${SHARED_FACTORY_ID}`);
      await expect(
        page.getByRole("heading", { name: "Audit access requires owner or approver" }),
      ).toBeVisible();
      await expect(page.getByRole("list", { name: "Audit events" })).toHaveCount(0);
      await expectNoSidewaysScroll(page);
      await page.context().clearCookies();
    }
  });

  test("Instance admin can switch to Instance scope without Factory membership", async ({
    page,
    request,
  }) => {
    const keyRes = await request.post("/api/v1/account/api-keys", {
      headers: { authorization: `Bearer ${ADMIN_KEY}`, "content-type": "application/json" },
      data: { name: "audit-e2e-admin-key" },
    });
    expect(keyRes.status(), await keyRes.text()).toBe(201);
    const keyId = ((await keyRes.json()) as { apiKeyRecord: { id: string } }).apiKeyRecord.id;

    try {
      await signIn(page, ADMIN_KEY);
      await page.goto(`/settings/audit?factory=${SHARED_FACTORY_ID}`);
      await expect(page.getByRole("heading", { name: "Audit" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Instance" })).toBeVisible();
      await page.getByRole("button", { name: "Instance" }).click();
      await expect(page.getByTestId("factory-context")).toContainText("Instance admin");
      const list = page.getByRole("list", { name: "Audit events" });
      await expect(list.getByText("api_key.created").first()).toBeVisible({ timeout: 10_000 });
      await expect(list.getByText("factory: ws-e2e-shared")).toHaveCount(0);
      await expectNoSidewaysScroll(page);
    } finally {
      await request.delete(`/api/v1/account/api-keys/${encodeURIComponent(keyId)}`, {
        headers: { authorization: `Bearer ${ADMIN_KEY}` },
      });
    }
  });
});
