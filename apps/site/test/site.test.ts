import { expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { site } from "../config";
import { readPosts } from "../posts";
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

test("rendering without posts leaves the Writing section out", () => {
  const html = renderHomeHtml(template, site, assets);

  expect(html).not.toContain("From the blog");
  expect(html).not.toContain("{{writing}}");
});

test("rendering with posts lists them in the Writing section, linked to /blog", () => {
  const html = renderHomeHtml(template, site, assets, [
    {
      slug: "newer",
      title: "A <newer> post",
      date: "2026-12-28",
      description: "Read \"this\" & that.",
      href: "/blog/newer",
    },
    {
      slug: "older",
      title: "An older post",
      date: "2026-12-01",
      description: "Older news.",
      href: "/blog/older",
    },
  ]);

  expect(html).toContain('<h2 id="writing-heading">From the blog</h2>');
  expect(html).toContain('<time datetime="2026-12-28">2026-12-28</time>');
  expect(html).toContain('<a href="/blog/newer">A &lt;newer&gt; post</a>');
  expect(html).toContain("Read &quot;this&quot; &amp; that.");
  expect(html).toContain('<a href="/blog/older">An older post</a>');
  expect(html.indexOf("/blog/newer")).toBeLessThan(html.indexOf("/blog/older"));
  expect(html).toContain('<a href="/blog">All posts</a>');
  expect(html).not.toContain("{{writing}}");
});

test("readPosts sorts newest first, then by title, and leaves drafts out", async () => {
  const dir = await mkdtemp(join(tmpdir(), "deepfactory-posts-"));
  const write = (file: string, frontmatter: string) =>
    writeFile(join(dir, file), `---\n${frontmatter}\n---\n\nBody.\n`);

  await write("older.mdx", 'title: Older\ndescription: Older one.\ndate: 2026-01-02\nauthor: Chris Pang');
  await write("newer.md", 'title: "Newer"\ndescription: Newer one.\ndate: 2026-03-04\nauthor: Chris Pang');
  await write("draft.mdx", "title: Draft\ndescription: Not out yet.\ndate: 2026-12-31\nauthor: Chris Pang\ndraft: true");
  await write("same-day-b.mdx", "title: Same day B\ndescription: b\ndate: 2026-03-04\nauthor: Chris Pang");
  await write("same-day-a.mdx", "title: Same day A\ndescription: a\ndate: 2026-03-04\nauthor: Chris Pang");

  const posts = await readPosts(dir);
  expect(posts.map((post) => post.slug)).toEqual(["newer", "same-day-a", "same-day-b", "older"]);
  expect(posts[0]).toEqual({
    slug: "newer",
    title: "Newer",
    date: "2026-03-04",
    description: "Newer one.",
    href: "/blog/newer",
  });
});

test("readPosts fails loudly when a post has no frontmatter or no title", async () => {
  const dir = await mkdtemp(join(tmpdir(), "deepfactory-posts-"));
  await writeFile(join(dir, "bare.mdx"), "No frontmatter here.\n");
  await expect(readPosts(dir)).rejects.toThrow('bare.mdx has no frontmatter.');

  await writeFile(join(dir, "bare.mdx"), "---\ndescription: Missing a title.\ndate: 2026-12-28\n---\n");
  await expect(readPosts(dir)).rejects.toThrow('bare.mdx has no "title" in its frontmatter.');
});
