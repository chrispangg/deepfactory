import type { site as siteConfig } from "./config";

export type SiteConfig = typeof siteConfig;

export function cloneUrlOf(repositoryUrl: string): string {
  if (!repositoryUrl) return "<repository-url>";
  return repositoryUrl.endsWith(".git") ? repositoryUrl : `${repositoryUrl}.git`;
}

export function renderHomeHtml(
  template: string,
  config: SiteConfig,
  assets: { entry: string; policy: string; style: string },
): string {
  const values: Record<string, string> = {
    ...config,
    ...assets,
    clone: cloneUrlOf(config.repositoryUrl),
  };
  return template
    .replace(/<!--repository-->(.*?)<!--\/repository-->/gs, config.repositoryUrl ? "$1" : "")
    .replace(/{{(\w+)}}/g, (_, key: string) => {
      const value = values[key];
      if (value === undefined) throw new Error(`index.html asks for ${key}, which build.ts doesn't have.`);
      return key === "style" ? value : value.replaceAll("<", "&lt;");
    });
}
