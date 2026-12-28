import { type InferPageType, loader } from "fumadocs-core/source";
import { defineCollections } from "fumadocs-mdx/macro";
import { z } from "zod";

/** The public website's address. Posts and the RSS feed link here. */
export const BLOG_SITE_URL = "https://factory.deepagentsdk.dev";

/**
 * Frontmatter every file in `content/blog` must carry. A post that doesn't match fails the build.
 * `date` stays a string so the build never shifts it across time zones.
 */
export const postFrontmatter = z.object({
  title: z.string().min(1),
  description: z.string().min(1),
  date: z.iso.date(),
  author: z.string().min(1),
  tags: z.array(z.string()).optional(),
  draft: z.boolean().optional(),
});

const posts = defineCollections({
  type: "doc",
  dir: "content/blog",
  schema: postFrontmatter,
});

export const blog = loader(posts.toFumadocsSource(), {
  baseUrl: "/blog",
});

export type BlogPost = InferPageType<typeof blog>;

/** Published posts, newest first, then by title. Drafts never leave the repository. */
export function getPosts(): BlogPost[] {
  return blog
    .getPages()
    .filter((post) => post.data.draft !== true)
    .sort(
      (a, b) => b.data.date.localeCompare(a.data.date) || a.data.title.localeCompare(b.data.title),
    );
}

/** A post's slug, which is its file name. */
export function slugOf(post: BlogPost): string {
  const slug = post.slugs[0];
  if (!slug) throw new Error(`${post.path} has no slug.`);
  return slug;
}

/** Rough reading time in minutes, from the text the post renders. */
export async function readingMinutes(post: BlogPost): Promise<number> {
  const text = await post.data.getText("processed");
  const words = text.split(/\s+/).filter(Boolean).length;
  return Math.max(1, Math.round(words / 200));
}
