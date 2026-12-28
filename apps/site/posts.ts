/**
 * Reads the blog's markdown files for the home page's Writing section. `apps/web` builds the
 * blog itself and validates each post's frontmatter with zod (`apps/web/src/lib/blog.ts`); the
 * home page only needs a title, date, description and link, so this is a small frontmatter read
 * with no markdown parser.
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

export interface PostSummary {
  /** The file name without its extension, which is also the post's URL segment. */
  slug: string;
  title: string;
  /** `YYYY-MM-DD`, as written in the post. */
  date: string;
  description: string;
  /** The post's address on this site. */
  href: string;
}

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---/;

/** Reads a `key: value` frontmatter line's value, without quotes around it. */
function field(frontmatter: string, key: string): string | undefined {
  const match = new RegExp(`^${key}:[ \\t]*(.*)$`, "m").exec(frontmatter);
  if (!match) return undefined;
  const value = match[1]!.trim();
  const quoted = /^"(.*)"$/.exec(value) ?? /^'(.*)'$/.exec(value);
  return quoted ? quoted[1]! : value;
}

/** The posts in `dir`, newest first then by title, with drafts left out. */
export async function readPosts(dir: string): Promise<PostSummary[]> {
  const files = (await readdir(dir))
    .filter((name) => name.endsWith(".mdx") || name.endsWith(".md"))
    .sort();

  const posts: PostSummary[] = [];
  for (const file of files) {
    const source = await readFile(join(dir, file), "utf8");
    const frontmatter = FRONTMATTER.exec(source)?.[1];
    if (!frontmatter) throw new Error(`${file} has no frontmatter.`);
    if (field(frontmatter, "draft") === "true") continue;

    const slug = file.replace(/\.mdx?$/, "");
    const title = field(frontmatter, "title");
    const date = field(frontmatter, "date");
    const description = field(frontmatter, "description");
    for (const [key, value] of [["title", title], ["date", date], ["description", description]] as const) {
      if (!value) throw new Error(`${file} has no "${key}" in its frontmatter.`);
    }
    posts.push({ slug, title: title!, date: date!, description: description!, href: `/blog/${slug}` });
  }

  return posts.sort((a, b) => b.date.localeCompare(a.date) || a.title.localeCompare(b.title));
}
