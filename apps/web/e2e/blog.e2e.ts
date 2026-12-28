import { expect, expectNoSidewaysScroll, test as base } from "./fixtures";
import { SITE_URL } from "./servers";

/** Fails a test if the page asks another site for anything. */
const test = base.extend<{ outsideCalls: string[] }>({
  outsideCalls: [
    async ({ context }, use) => {
      const calls: string[] = [];
      context.on("request", (request) => {
        const { origin, protocol } = new URL(request.url());
        if (protocol !== "data:" && origin !== SITE_URL) calls.push(request.url());
      });
      await use(calls);
      expect(calls, "requests to other sites").toEqual([]);
    },
    { auto: true },
  ],
});
test.use({ baseURL: SITE_URL });

const starter = "Welcome to the DeepFactory blog";

test("the home page shows the Writing section and leads to the blog", async ({ page }) => {
  await page.goto("/");

  const writing = page.getByRole("region", { name: "From the blog" });
  await expect(writing.getByRole("link", { name: starter })).toHaveAttribute(
    "href",
    "/blog/hello-from-deepfactory",
  );
  await expect(writing).toContainText("2026-12-28");
  await expect(writing).toContainText("What this blog will cover, and how each post is written.");
  await expect(writing.getByRole("link", { name: "All posts" })).toHaveAttribute("href", "/blog");

  const nav = page.getByRole("navigation", { name: "Main" });
  await expect(nav.getByRole("link", { name: "Blog" })).toHaveAttribute("href", "/blog");

  await writing.getByRole("link", { name: "All posts" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Blog");
  await expect(page.getByRole("link", { name: starter })).toHaveAttribute(
    "href",
    "/blog/hello-from-deepfactory",
  );
});

test("/blog lists the starter post and opens it", async ({ page }) => {
  await page.goto("/blog");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Blog");

  const main = page.getByRole("main");
  const post = main.getByRole("link", { name: starter });
  await expect(post).toHaveAttribute("href", "/blog/hello-from-deepfactory");
  await expect(main).toContainText("2026-12-28");
  await expect(main).toContainText("Chris Pang");
  await expect(main).toContainText("What this blog will cover, and how each post is written.");

  await post.click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(starter);
});

test("a post renders its title and body, with links back to the blog", async ({ page }) => {
  await page.goto("/blog/hello-from-deepfactory");

  await expect(page.getByRole("heading", { level: 1 })).toHaveText(starter);
  const main = page.getByRole("main");
  await expect(main).toContainText("DeepFactory is a software factory you host yourself.");
  await expect(main).toContainText("2026-12-28");
  await expect(main).toContainText("Chris Pang");
  await expect(main.getByRole("link", { name: "docs", exact: true })).toHaveAttribute("href", "/docs");
  await expect(main.getByRole("link", { name: "demo", exact: true })).toHaveAttribute("href", "/demo");

  const back = main.getByRole("link", { name: "← All posts" });
  await expect(back).toHaveAttribute("href", "/blog");
  await back.click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Blog");
});

test("the blog has an RSS feed", async ({ page }) => {
  const response = await page.request.get("/blog/rss.xml");
  expect(response.status()).toBe(200);
  const xml = await response.text();
  expect(xml).toContain("<title>DeepFactory blog</title>");
  expect(xml).toContain("<link>https://factory.deepagentsdk.dev/blog/hello-from-deepfactory</link>");
  expect(xml).toContain("<pubDate>Mon, 28 Dec 2026 00:00:00 GMT</pubDate>");
});

test("the blog fits narrow screens", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto("/blog");
  await expectNoSidewaysScroll(page);
  await page.goto("/blog/hello-from-deepfactory");
  await expectNoSidewaysScroll(page);
});
