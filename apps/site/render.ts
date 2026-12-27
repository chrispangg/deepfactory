import type { site as siteConfig } from "./config";
import type { PostSummary } from "./posts";

export type SiteConfig = typeof siteConfig;

export function cloneUrlOf(repositoryUrl: string): string {
  if (!repositoryUrl) return "<repository-url>";
  return repositoryUrl.endsWith(".git") ? repositoryUrl : `${repositoryUrl}.git`;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/** The Writing section's list, from the posts `build.ts` read. Plain links, no script. */
function writingHtml(posts: PostSummary[]): string {
  const items = posts
    .map(
      (post) =>
        `      <li><time datetime="${escapeHtml(post.date)}">${escapeHtml(post.date)}</time><h3><a href="${escapeHtml(post.href)}">${escapeHtml(post.title)}</a></h3><p>${escapeHtml(post.description)}</p></li>`,
    )
    .join("\n");
  return `<ol>\n${items}\n    </ol>\n    <p class="all"><a href="/blog">All posts</a></p>`;
}

export function renderHomeHtml(
  template: string,
  config: SiteConfig,
  assets: { entry: string; policy: string; style: string },
  posts: PostSummary[] = [],
): string {
  const values: Record<string, string> = {
    ...config,
    ...assets,
    clone: cloneUrlOf(config.repositoryUrl),
    writing: writingHtml(posts),
  };
  // Already HTML (built above, or CSS), so they skip the text escaping below.
  const raw = new Set(["style", "writing"]);
  return template
    .replace(/<!--repository-->(.*?)<!--\/repository-->/gs, config.repositoryUrl ? "$1" : "")
    .replace(/<!--writing-->(.*?)<!--\/writing-->/gs, posts.length > 0 ? "$1" : "")
    .replace(/{{(\w+)}}/g, (_, key: string) => {
      const value = values[key];
      if (value === undefined) throw new Error(`index.html asks for ${key}, which build.ts doesn't have.`);
      return raw.has(key) ? value : value.replaceAll("<", "&lt;");
    });
}
