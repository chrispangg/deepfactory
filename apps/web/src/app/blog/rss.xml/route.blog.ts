import { BLOG_SITE_URL, getPosts } from "@/lib/blog";

export const dynamic = "force-static";

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

/** `2026-12-28` as an RFC 822 date at UTC midnight, the same in every time zone. */
function rfc822(date: string): string {
  return new Date(`${date}T00:00:00Z`).toUTCString();
}

export function GET() {
  const posts = getPosts();
  const items = posts
    .map((post) => {
      const link = `${BLOG_SITE_URL}${post.url}`;
      return [
        "    <item>",
        `      <title>${escapeXml(post.data.title)}</title>`,
        `      <link>${escapeXml(link)}</link>`,
        `      <guid isPermaLink="true">${escapeXml(link)}</guid>`,
        `      <description>${escapeXml(post.data.description)}</description>`,
        `      <pubDate>${rfc822(post.data.date)}</pubDate>`,
        `      <dc:creator>${escapeXml(post.data.author)}</dc:creator>`,
        "    </item>",
      ].join("\n");
    })
    .join("\n");

  const latest = posts[0];
  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:atom="http://www.w3.org/2005/Atom">',
    "  <channel>",
    "    <title>DeepFactory blog</title>",
    `    <link>${BLOG_SITE_URL}/blog</link>`,
    "    <description>How the factory works, self-hosting notes, cost and limits, and release notes.</description>",
    "    <language>en</language>",
    `    <atom:link href="${BLOG_SITE_URL}/blog/rss.xml" rel="self" type="application/rss+xml" />`,
    ...(latest ? [`    <lastBuildDate>${rfc822(latest.data.date)}</lastBuildDate>`] : []),
    ...(items ? [items] : []),
    "  </channel>",
    "</rss>",
    "",
  ].join("\n");

  return new Response(xml, {
    headers: { "Content-Type": "application/rss+xml; charset=utf-8" },
  });
}
