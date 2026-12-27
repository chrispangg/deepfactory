import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { BrandMark } from "@/components/brand-mark";
import { ThemeToggle } from "@/components/theme-toggle";
import { BLOG_SITE_URL } from "@/lib/blog";

const NAV_LINK =
  "text-muted-foreground underline-offset-4 hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-signal";

export const metadata: Metadata = {
  alternates: {
    types: { "application/rss+xml": `${BLOG_SITE_URL}/blog/rss.xml` },
  },
};

export default function BlogLayout({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-screen flex-col bg-background text-foreground">
      <header className="border-b border-border px-6">
        <nav
          aria-label="Blog"
          className="mx-auto flex w-full max-w-3xl flex-wrap items-center gap-x-6 gap-y-2 py-5 font-mono text-sm"
        >
          {/* Plain link: on the public site `/` is the marketing page, not the app's home. */}
          <a
            href="/"
            className="inline-flex items-center gap-2 text-foreground focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-signal"
          >
            <BrandMark size={20} />
            <span className="font-display text-[22px] leading-none">DeepFactory</span>
          </a>
          <span className="mr-auto" />
          <Link href="/blog" className={NAV_LINK}>
            Blog
          </Link>
          <Link href="/docs" className={NAV_LINK}>
            Docs
          </Link>
          <ThemeToggle />
        </nav>
      </header>
      <main className="mx-auto w-full max-w-3xl flex-1 px-6 py-12">{children}</main>
      <footer className="border-t border-border px-6 py-6 font-mono text-xs text-muted-foreground">
        <p className="mx-auto w-full max-w-3xl">
          <a
            href="/blog/rss.xml"
            className="underline-offset-4 hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-signal"
          >
            RSS
          </a>
        </p>
      </footer>
    </div>
  );
}
