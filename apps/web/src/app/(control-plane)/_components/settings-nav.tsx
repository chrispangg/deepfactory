"use client";

import { ArrowLeft } from "lucide-react";
import Link from "next/link";
import { useControlPlane } from "@/app/provider";
import { ControlPlaneNav } from "@/components/control-plane-nav";
import { HOME_ROUTE } from "@/lib/control-plane-routes";

export function SettingsNav() {
  const { isSampleMode, authState, coordinatorEnabled } = useControlPlane();
  const showAdminOnly = isSampleMode || !authState?.authEnabled || authState.role === "admin";
  const showWorkspaces = coordinatorEnabled && !process.env.NEXT_PUBLIC_DEMO_REQUEST;

  return (
    <nav
      aria-label="Settings"
      className="flex shrink-0 flex-wrap items-center gap-x-1 gap-y-1 border-b border-border bg-background px-2 py-2 font-mono sm:px-3 xl:w-60 xl:flex-col xl:flex-nowrap xl:items-stretch xl:overflow-y-auto xl:border-r xl:border-b-0 xl:py-4"
    >
      <Link
        href={HOME_ROUTE}
        className="hidden items-center gap-2 rounded-md px-2.5 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground xl:flex"
      >
        <ArrowLeft className="h-3.5 w-3.5" />
        All runs
      </Link>
      <ControlPlaneNav
        variant="sidebar"
        showAdminOnly={showAdminOnly}
        showWorkspaces={showWorkspaces}
        className="contents xl:mt-5 xl:block xl:space-y-5"
      />
    </nav>
  );
}
