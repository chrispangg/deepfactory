import type { BaseLayoutProps } from "fumadocs-ui/layouts/shared";
import { Bot } from "lucide-react";
import { BrandMark } from "@/components/brand-mark";

const DEFAULT_GITHUB_URL = "https://github.com/chrispangg/deepfactory";
const GITHUB_URL = (process.env.NEXT_PUBLIC_GITHUB_URL ?? DEFAULT_GITHUB_URL).trim() || undefined;

export function docsLayoutOptions(): BaseLayoutProps {
  return {
    githubUrl: GITHUB_URL,
    nav: {
      title: (
        <span className="inline-flex items-center gap-2">
          <BrandMark size={20} />
          <span className="font-display text-[22px] text-foreground">DeepFactory Docs</span>
        </span>
      ),
      url: "/docs",
    },
    links: [
      {
        icon: <Bot className="h-4 w-4" />,
        text: "Control Plane",
        url: "/",
        active: "none",
      },
    ],
  };
}
