import type { Metadata } from "next";
import Link from "next/link";
import { BLOG_SITE_URL, getPosts, readingMinutes, slugOf } from "@/lib/blog";

const DESCRIPTION =
  "Notes on how DeepFactory works, self-hosting it, what it costs, and what shipped.";

export const metadata: Metadata = {
  title: "Blog",
  description: DESCRIPTION,
  alternates: { canonical: `${BLOG_SITE_URL}/blog` },
  openGraph: {
    type: "website",
    title: "DeepFactory blog",
    description: DESCRIPTION,
    url: `${BLOG_SITE_URL}/blog`,
    siteName: "DeepFactory",
  },
};

export default async function BlogIndexPage() {
  const posts = getPosts();
  const entries = await Promise.all(
    posts.map(async (post) => ({ post, minutes: await readingMinutes(post) })),
  );

  return (
    <div>
      <header className="border-b border-border pb-8">
        <h1 className="font-display text-5xl leading-none">Blog</h1>
        <p className="mt-3 max-w-xl text-base text-muted-foreground">
          How the factory works, self-hosting notes, cost and limits, and release notes.
        </p>
      </header>

      {entries.length === 0 ? (
        <p className="py-10 text-muted-foreground">No posts yet.</p>
      ) : (
        <ol className="divide-y divide-border">
          {entries.map(({ post, minutes }) => {
            const headingId = `post-${slugOf(post)}`;
            return (
              <li key={post.url} className="py-8 first:pt-8 last:pb-0">
                <article aria-labelledby={headingId}>
                  <p className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-xs uppercase tracking-wider text-muted-foreground">
                    <time dateTime={post.data.date}>{post.data.date}</time>
                    <span aria-hidden>·</span>
                    <span>{post.data.author}</span>
                    <span aria-hidden>·</span>
                    <span>{minutes} min read</span>
                  </p>
                  <h2 id={headingId} className="mt-3 font-display text-3xl leading-none">
                    <Link
                      href={post.url}
                      className="underline-offset-8 hover:text-signal-text hover:underline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-signal"
                    >
                      {post.data.title}
                    </Link>
                  </h2>
                  <p className="mt-3 text-base leading-relaxed text-muted-foreground">
                    {post.data.description}
                  </p>
                  {post.data.tags && post.data.tags.length > 0 ? (
                    <ul className="mt-4 flex flex-wrap gap-2" aria-label="Tags">
                      {post.data.tags.map((tag) => (
                        <li
                          key={tag}
                          className="border border-border px-2 py-0.5 font-mono text-xs text-muted-foreground"
                        >
                          {tag}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </article>
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}
