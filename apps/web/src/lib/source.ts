import { llms, loader } from "fumadocs-core/source";
import { defineDocs } from "fumadocs-mdx/macro";
import {
  BookOpen,
  Bot,
  Code2,
  Cpu,
  GitBranch,
  Layers,
  Plug,
  Rocket,
  Server,
  Shield,
  Terminal,
  Workflow,
} from "lucide-react";
import { createElement } from "react";

const DOC_ICONS = {
  BookOpen,
  Bot,
  Code2,
  Cpu,
  GitBranch,
  Layers,
  Plug,
  Rocket,
  Server,
  Shield,
  Terminal,
  Workflow,
} as const;

const docs = defineDocs({
  dir: "content/docs",
});

export const source = loader(docs.toFumadocsSource(), {
  baseUrl: "/docs",
  icon(icon) {
    if (!icon) return;
    if (icon in DOC_ICONS) {
      return createElement(DOC_ICONS[icon as keyof typeof DOC_ICONS]);
    }
  },
});

export const docsLlms = llms(source, {
  renderPage: async (page) =>
    `# ${page.data.title} (${page.url})\n\n${await page.data.getText("processed")}`,
});
