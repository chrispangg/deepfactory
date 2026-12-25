import { expect, expectNoSidewaysScroll, type Page, test } from "./fixtures";

const SIZES = [
  { width: 390, height: 500 },
  { width: 390, height: 844 },
  { width: 768, height: 1024 },
  { width: 886, height: 600 },
  { width: 886, height: 1400 },
  { width: 1024, height: 500 },
  { width: 1440, height: 900 },
];

async function openStudio(page: Page) {
  await page.goto("/settings/admin/studio");
  const editor = page.getByRole("textbox", { name: "Editor for factory.yaml" });
  await expect(editor).toHaveValue(/schemaVersion/);
  return editor;
}

for (const { width, height } of SIZES) {
  test(`the factory editor fills its space at ${width}x${height}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const editor = await openStudio(page);

    const box = (await editor.boundingBox())!;
    const panel = (await page.getByText("Open Factory Spec v0.2.0 Compiler").boundingBox())!;
    expect(panel.y - (box.y + box.height), "empty space under the text").toBeLessThan(20);
    expect(box.height).toBeGreaterThanOrEqual(height * 0.45);
    await expectNoSidewaysScroll(page);

    await editor.press("ControlOrMeta+End");
    await editor.pressSequentially(`\n# ${"long ".repeat(60)}${"x".repeat(300)}\n# last line`);
    await expect(editor).toHaveValue(/\n# last line$/);
    const end = await editor.evaluate((element: HTMLTextAreaElement) => ({
      below: element.scrollHeight - element.clientHeight - element.scrollTop,
      sideways: element.scrollWidth - element.clientWidth,
    }));
    // The caret's line is in view, so at most the padding under it is left to scroll.
    expect(end.below).toBeLessThanOrEqual(24);
    expect(end.sideways).toBeLessThanOrEqual(0);
  });
}

test("the factory editor saves from the keyboard and keeps its place", async ({ page }) => {
  const saves: { path: string; content: string; validateOnly: boolean }[] = [];
  // The server edits the sample factory in this repository, so the save stops here.
  await page.route("**/api/v1/factory/files", async (route) => {
    if (route.request().method() !== "PUT") return route.fallback();
    const body = route.request().postDataJSON();
    saves.push(body);
    await route.fulfill({ json: { ok: true, saved: true, path: body.path, diagnostics: [] } });
  });
  const editor = await openStudio(page);
  await editor.press("ControlOrMeta+End");
  await editor.pressSequentially("# saved from the keyboard");
  const scrollTop = await editor.evaluate((element) => element.scrollTop);
  expect(scrollTop).toBeGreaterThan(0);
  await editor.press("ControlOrMeta+s");

  await expect(page.getByText(/Saved & Valid/)).toBeVisible();
  expect(saves).toHaveLength(1);
  expect(saves[0]).toMatchObject({ path: "factory.yaml", validateOnly: false });
  expect(saves[0]!.content).toMatch(/# saved from the keyboard$/);
  await expect(editor).toBeFocused();
  expect(await editor.evaluate((element) => element.scrollTop)).toBe(scrollTop);
});

test("another factory file opens at its top, and drafts are kept", async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 500 });
  const editor = await openStudio(page);
  await editor.press("ControlOrMeta+End");
  await editor.pressSequentially("# draft");

  await page.getByRole("button", { name: /implementation-quality\/scorer\.md/ }).click();
  const scorer = page.getByRole("textbox", { name: /^Editor for scorers\// });
  await expect(scorer).toHaveValue(/Implementation Code Quality/);
  const scroll = await scorer.evaluate((element) => ({
    top: element.scrollTop,
    canScroll: element.scrollHeight > element.clientHeight,
  }));
  expect(scroll).toEqual({ top: 0, canScroll: true });

  await page.getByRole("button", { name: /^factory\.yaml/ }).click();
  await expect(editor).toHaveValue(/# draft$/);
});

test("validation errors can be reached in a short, wide window", async ({ page }) => {
  await page.route("**/api/v1/factory/files", (route) =>
    route.request().method() === "PUT"
      ? route.fulfill({
          json: {
            ok: false,
            saved: false,
            path: "factory.yaml",
            diagnostics: Array.from({ length: 6 }, (_, index) => ({
              severity: "error",
              code: `EXAMPLE_${index + 1}`,
              message: "Example problem.",
              file: "factory.yaml",
              line: index + 1,
            })),
          },
        })
      : route.fallback(),
  );
  await page.setViewportSize({ width: 1024, height: 420 });
  await openStudio(page);
  await page.getByRole("button", { name: "Validate" }).click();
  const last = page.getByText("EXAMPLE_6");
  await expect(last).toBeAttached();
  await page.mouse.move(700, 390);
  await expect(async () => {
    await page.mouse.wheel(0, 400);
    await expect(last).toBeInViewport({ ratio: 1, timeout: 500 });
  }).toPass({ timeout: 10_000 });
});
