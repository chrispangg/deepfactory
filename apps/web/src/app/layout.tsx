import type { Metadata } from "next";
import type { ReactNode } from "react";
import { FumadocsProvider } from "@/features/docs/components/fumadocs-provider";
import "./globals.css";

const siteUrl = process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:4310";

export const metadata: Metadata = {
  metadataBase: new URL(siteUrl),
  title: {
    default: "SpecFoundry — Open Factory Control Plane",
    template: "%s | SpecFoundry",
  },
  description:
    "Self-hosted Open Factory Spec control plane for Cloud Agent Runs, Blueprints, Human Gates, Scorers, and Benchmarks.",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className="dark" suppressHydrationWarning>
      <body className="flex min-h-screen flex-col bg-background text-foreground antialiased selection:bg-primary/20">
        <FumadocsProvider>{children}</FumadocsProvider>
      </body>
    </html>
  );
}
