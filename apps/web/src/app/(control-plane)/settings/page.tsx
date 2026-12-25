"use client";

import { Loader2, LogOut } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { useControlPlane } from "@/app/provider";
import { Button } from "@/components/ui/button";

const ROLE_SUMMARIES = {
  admin: "Admin. You can run agents, approve gates, run benchmarks, and manage repo secrets.",
  operator:
    "Operator. You can run agents, approve gates, and run benchmarks, but not manage repo secrets.",
  viewer: "Viewer. You can see runs and reports, but not start work or change settings.",
} as const;

function DetailRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5 border-t border-border py-3 text-sm sm:flex-row sm:gap-6">
      <dt className="shrink-0 font-mono text-xs text-muted-foreground sm:w-44">{label}</dt>
      <dd className="min-w-0 break-words font-mono text-xs text-foreground">{children}</dd>
    </div>
  );
}

export default function AccountPage() {
  const {
    isSampleMode,
    authState,
    loggingOut,
    handleLogout,
    factoryData,
    stateStoreName,
    sseConnected,
  } = useControlPlane();
  const user = authState?.authenticated ? authState.user : null;

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-3xl space-y-10 p-4 sm:p-6 xl:mx-0 xl:px-10 xl:py-8">
        <section>
          <h1 className="font-display text-[32px] text-foreground">Account</h1>
          {user ? (
            <div className="mt-3 flex flex-wrap items-center justify-between gap-4 border-t border-border pt-4">
              <div className="space-y-1">
                <p className="font-mono text-sm font-medium text-foreground">{user}</p>
                {authState?.role && (
                  <p className="text-sm text-muted-foreground">{ROLE_SUMMARIES[authState.role]}</p>
                )}
              </div>
              <Button variant="outline" disabled={loggingOut} onClick={() => void handleLogout()}>
                {loggingOut ? <Loader2 className="animate-spin" /> : <LogOut />}
                Sign out
              </Button>
            </div>
          ) : (
            <p className="mt-2 max-w-xl text-sm leading-relaxed text-muted-foreground">
              {isSampleMode
                ? "You're looking at sample data, so there's no account."
                : "Sign-in is off. Anyone who can reach this server can use everything on it."}{" "}
              <Link
                href="/docs/self-hosting/security-and-networking"
                className="text-signal-text underline underline-offset-4 hover:text-foreground"
              >
                {isSampleMode ? "Read about sign-in and roles" : "Turn on sign-in"}
              </Link>
            </p>
          )}
        </section>

        <section>
          <h2 className="mb-3 font-mono text-xs font-semibold tracking-wider text-muted-foreground uppercase">
            This server
          </h2>
          <dl className="border-b border-border">
            <DetailRow label="Factory">{factoryData?.factory.name}</DetailRow>
            <DetailRow label="Open Factory Spec">v{factoryData?.factory.schemaVersion}</DetailRow>
            <DetailRow label="Database">{stateStoreName}</DetailRow>
            <DetailRow label="Live updates">
              {isSampleMode ? "Off for sample data" : sseConnected ? "Connected" : "Reconnecting"}
            </DetailRow>
          </dl>
        </section>
      </div>
    </div>
  );
}
