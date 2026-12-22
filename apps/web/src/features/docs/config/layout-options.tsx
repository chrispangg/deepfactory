import type { BaseLayoutProps } from "fumadocs-ui/layouts/shared";
import { Bot, Workflow } from "lucide-react";

const GITHUB_URL =
  process.env.NEXT_PUBLIC_GITHUB_URL ?? "https://github.com/specfoundry/specfoundry";

export function docsLayoutOptions(): BaseLayoutProps {
  return {
    githubUrl: GITHUB_URL,
    nav: {
      title: (
        <span className="inline-flex items-center gap-2 font-semibold tracking-tight">
          <span className="flex h-6 w-6 items-center justify-center rounded-md border border-emerald-500/35 bg-emerald-500/15 text-emerald-400">
            <Workflow className="h-3.5 w-3.5" />
          </span>
          <span>SpecFoundry Docs</span>
        </span>
      ),
      url: "/docs",
    },
    links: [
      {
        icon: <Bot className="h-4 w-4" />,
        text: "Control Plane",
        url: "/runs",
        active: "none",
      },
    ],
  };
}
