"use client";

import {
  ArrowRight,
  Award,
  FolderKanban,
  Inbox,
  KeyRound,
  KeySquare,
  Loader2,
  LogOut,
  Server,
} from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { useControlPlane } from "@/app/provider";
import { Button } from "@/components/ui/button";
import { ADMIN_ROUTES, HOME_ROUTE, MANAGER_PATH } from "@/lib/control-plane-routes";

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

function HubLink({
  href,
  icon: Icon,
  title,
  description,
}: {
  href: string;
  icon: typeof Inbox;
  title: string;
  description: string;
}) {
  return (
    <Link
      href={href}
      className="group flex items-start gap-3 rounded-md border border-border bg-card p-3.5 transition-colors outline-none hover:border-signal focus-visible:ring-2 focus-visible:ring-signal"
    >
      <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-md border border-border bg-secondary text-muted-foreground transition-colors group-hover:border-signal group-hover:text-signal-text">
        <Icon className="size-3.5" aria-hidden />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5 text-sm font-medium text-foreground">
          {title}
          <ArrowRight className="size-3.5 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:text-signal-text" aria-hidden />
        </span>
        <span className="mt-1 block text-xs leading-relaxed text-muted-foreground">
          {description}
        </span>
      </span>
    </Link>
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
    coordinatorEnabled,
  } = useControlPlane();
  const user = authState?.authenticated ? authState.user : null;
  const canManage = isSampleMode || !authState?.authEnabled || authState.role === "admin";
  const showWorkspaces = coordinatorEnabled && !process.env.NEXT_PUBLIC_DEMO_REQUEST;

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-4xl space-y-10 p-4 sm:p-6 xl:mx-0 xl:px-10 xl:py-8">
        <section>
          <h1 className="font-display text-[32px] text-foreground">Settings &amp; admin</h1>
          <p className="mt-2 max-w-2xl text-sm leading-relaxed text-muted-foreground">
            One place to pick your next step in the workflow, manage your account, and check what
            this server is running.
          </p>
        </section>

        <section>
          <h2 className="mb-3 font-mono text-xs font-semibold tracking-wider text-muted-foreground uppercase">
            Your workflow
          </h2>
          <div className="grid gap-3 sm:grid-cols-2">
            <HubLink
              href={HOME_ROUTE}
              icon={Inbox}
              title="Work inbox"
              description="Start a run, see what needs your approval, and follow working and finished runs."
            />
            {showWorkspaces && (
              <HubLink
                href={MANAGER_PATH}
                icon={FolderKanban}
                title="Workspaces"
                description="Coordinate ongoing work with Factory Manager workspaces, tasks, and shared docs."
              />
            )}
            <HubLink
              href={ADMIN_ROUTES.factory}
              icon={Server}
              title="Server factory"
              description="Inspect health, runtime providers, the Blueprint graph, and read-only factory files."
            />
            <HubLink
              href={ADMIN_ROUTES.quality}
              icon={Award}
              title="Quality & spend"
              description="Choose between scorer evaluations, benchmark comparisons, and token/USD analytics."
            />
          </div>
        </section>

        <section>
          <h2 className="mb-3 font-mono text-xs font-semibold tracking-wider text-muted-foreground uppercase">
            Account
          </h2>
          {user ? (
            <div className="flex flex-wrap items-center justify-between gap-4 border-t border-border pt-4">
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

        {canManage && (
          <section>
            <h2 className="mb-3 font-mono text-xs font-semibold tracking-wider text-muted-foreground uppercase">
              Admin configuration
            </h2>
            <div className="grid gap-3 sm:grid-cols-2">
              <HubLink
                href={ADMIN_ROUTES.providers}
                icon={KeySquare}
                title="Providers"
                description="Add or replace model API keys, test them, and choose defaults for new runs."
              />
              <HubLink
                href={ADMIN_ROUTES.secrets}
                icon={KeyRound}
                title="Repo secrets"
                description="Manage write-only per-repository credentials used by runs and automations."
              />
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
