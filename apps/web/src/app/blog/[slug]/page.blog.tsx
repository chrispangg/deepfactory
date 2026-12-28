import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getMDXComponents } from "@/features/docs/components/mdx-components";
import { BLOG_SITE_URL, blog, getPosts, readingMinutes, slugOf } from "@/lib/blog";

export function generateStaticParams() {
  return getPosts().map((post) => ({ slug: slugOf(post) }));
}

// `next typegen` doesn't model routes whose page file is `page.blog.tsx`, so these props are
// typed here instead of with `PageProps<"/blog/[slug]">`.
type BlogPostProps = { params: Promise<{ slug: string }> };

async function postFor(slug: string) {
  const page = blog.getPage([slug]);
  if (!page || page.data.draft === true) notFound();
  return page;
}

export async function generateMetadata(props: BlogPostProps): Promise<Metadata> {
  const { slug } = await props.params;
  const page = await postFor(slug);
  const url = `${BLOG_SITE_URL}/blog/${slug}`;
  return {
    title: page.data.title,
    description: page.data.description,
    alternates: { canonical: url },
    openGraph: {
      type: "article",
      title: page.data.title,
      description: page.data.description,
      url,
      siteName: "DeepFactory",
      publishedTime: page.data.date,
      authors: [page.data.author],
      tags: page.data.tags,
    },
  };
}

export default async function BlogPostPage(props: BlogPostProps) {
  const { slug } = await props.params;
  const page = await postFor(slug);
  const { body: MDX } = await page.data.load();
  const minutes = await readingMinutes(page);

  return (
    <article className="df-blog">
      <p className="font-mono text-sm">
        <Link
          href="/blog"
          className="text-muted-foreground underline-offset-4 hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-signal"
        >
          ← All posts
        </Link>
      </p>

      <header className="mt-8 border-b border-border pb-8">
        <p className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-xs uppercase tracking-wider text-muted-foreground">
          <time dateTime={page.data.date}>{page.data.date}</time>
          <span aria-hidden>·</span>
          <span>{page.data.author}</span>
          <span aria-hidden>·</span>
          <span>{minutes} min read</span>
        </p>
        <h1 className="mt-4 font-display text-5xl leading-none">{page.data.title}</h1>
        <p className="mt-4 text-lg text-muted-foreground">{page.data.description}</p>
        {page.data.tags && page.data.tags.length > 0 ? (
          <ul className="mt-4 flex flex-wrap gap-2" aria-label="Tags">
            {page.data.tags.map((tag) => (
              <li
                key={tag}
                className="border border-border px-2 py-0.5 font-mono text-xs text-muted-foreground"
              >
                {tag}
              </li>
            ))}
          </ul>
        ) : null}
      </header>

      <div className="prose mt-10 max-w-none">
        <MDX components={getMDXComponents()} />
      </div>

      <footer className="mt-12 border-t border-border pt-6 font-mono text-sm">
        <Link
          href="/blog"
          className="text-muted-foreground underline-offset-4 hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-signal"
        >
          ← Back to the blog
        </Link>
      </footer>
    </article>
  );
}
