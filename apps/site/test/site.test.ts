import { expect, test } from "bun:test";
import { join } from "node:path";
import { site } from "../config";
import { cloneUrlOf, renderHomeHtml } from "../render";

const template = await Bun.file(join(import.meta.dir, "../src/index.html")).text();
const assets = { entry: "/page-test.js", policy: "default-src 'self'", style: "body{}" };

test("site config points to the chrispangg/deepfactory GitHub repository", () => {
  expect(site.repositoryUrl).toBe("https://github.com/chrispangg/deepfactory");
  expect(cloneUrlOf(site.repositoryUrl)).toBe("https://github.com/chrispangg/deepfactory.git");
  expect(cloneUrlOf("https://github.com/chrispangg/deepfactory.git")).toBe(
    "https://github.com/chrispangg/deepfactory.git",
  );
  expect(cloneUrlOf("")).toBe("<repository-url>");
});

test("rendered home page uses the real clone URL and includes GitHub links", () => {
  const html = renderHomeHtml(template, site, assets);

  expect(html).not.toContain("<repository-url>");
  expect(html).not.toContain("&lt;repository-url>");
  expect(html).toContain("git clone https://github.com/chrispangg/deepfactory.git deepfactory");

  const githubLinks = html.match(/<a href="https:\/\/github\.com\/chrispangg\/deepfactory">GitHub<\/a>/g) ?? [];
  expect(githubLinks).toHaveLength(2);
});

test("rendering without repositoryUrl falls back to placeholder and omits GitHub links", () => {
  const html = renderHomeHtml(template, { ...site, repositoryUrl: "" }, assets);

  expect(html).toContain("git clone &lt;repository-url> deepfactory");
  expect(html).not.toContain(">GitHub</a>");
});
