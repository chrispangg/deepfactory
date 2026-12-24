"use client";

import {
  ArrowUpRight,
  BookOpen,
  Loader2,
  RefreshCw,
  Search,
  Settings,
  Workflow,
  XCircle,
} from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { useControlPlane } from "@/app/provider";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { AuthGate } from "@/features/auth/components/auth-gate";
import { CHAT_PATH, HOME_ROUTE, SETTINGS_ROUTE } from "@/lib/control-plane-routes";
import { cn } from "@/lib/utils";
import { DemoBar } from "./demo-bar";

function TopBarLink({
  href,
  active = false,
  label,
  children,
}: {
  href: string;
  active?: boolean;
  label?: string;
  children: ReactNode;
}) {
  return (
    <Link
      href={href}
      aria-label={label}
      title={label}
      aria-current={active ? "page" : undefined}
      className={`flex h-8 items-center gap-1.5 rounded-md px-2.5 text-[13px] transition-colors ${
        active ? "bg-zinc-900 text-zinc-100" : "text-zinc-400 hover:text-zinc-100"
      }`}
    >
      {children}
    </Link>
  );
}

export function ControlPlaneShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const {
    isSampleMode,
    authState,
    authChecked,
    requiresLogin,
    handleAuthenticated,
    factoryData,
    loading,
    error,
    setError,
    banner,
    setBanner,
    loadSnapshot,
  } = useControlPlane();

  if (!authChecked) {
    return (
      <div className="flex h-screen items-center justify-center bg-zinc-950 text-zinc-300">
        <div className="flex items-center gap-2.5 text-sm">
          <Loader2 className="h-4 w-4 animate-spin text-emerald-400" />
          Connecting to SpecFoundry Control Plane...
        </div>
      </div>
    );
  }

  if (requiresLogin) {
    return <AuthGate onAuthenticated={handleAuthenticated} />;
  }

  if (loading && !factoryData) {
    return (
      <div className="flex h-screen items-center justify-center bg-zinc-950 text-zinc-300">
        <div className="flex items-center gap-2.5 text-sm">
          <Loader2 className="h-4 w-4 animate-spin text-emerald-400" />
          Connecting to SpecFoundry Control Plane...
        </div>
      </div>
    );
  }

  if (error && !factoryData) {
    return (
      <div className="flex h-screen items-center justify-center bg-zinc-950 p-6 text-zinc-200">
        <div className="max-w-md rounded-xl border border-rose-500/40 bg-rose-950/30 p-5 space-y-3">
          <div className="flex items-center gap-2 text-rose-300 font-semibold text-sm">
            <XCircle className="h-4 w-4" />
            Control Plane API unreachable
          </div>
          <p className="text-xs text-rose-200/90 leading-relaxed">{error}</p>
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant="outline" onClick={() => void loadSnapshot()}>
              <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
              Retry Connection
            </Button>
            <Button asChild size="sm" variant="ghost" className="text-zinc-200 hover:text-white">
              <Link href="/docs">
                <BookOpen className="mr-1.5 h-3.5 w-3.5 text-emerald-400" />
                Open Docs
              </Link>
            </Button>
          </div>
        </div>
      </div>
    );
  }

  const user = authState?.authenticated ? authState.user : null;
  // A chat has its own header and sidebar, and scrolls inside itself so its message box stays put.
  const isChat = pathname.startsWith(CHAT_PATH);

  return (
    <div
      className={cn(
        "flex flex-col bg-zinc-950 text-zinc-100",
        isChat
          ? "h-dvh overflow-hidden"
          : "min-h-screen overflow-x-hidden lg:h-screen lg:overflow-hidden",
      )}
    >
      {!isChat && <header className="flex h-13 shrink-0 items-center gap-1 border-b border-zinc-800/90 bg-zinc-950 px-2 sm:px-4">
        <Link
          href={HOME_ROUTE}
          className="flex items-center gap-2 rounded-md px-1 py-1"
        >
          <Workflow className="h-4.5 w-4.5 text-emerald-400" />
          <span className="text-sm font-semibold tracking-tight text-zinc-100">
            SpecFoundry
          </span>
        </Link>

        <div className="ml-auto flex items-center gap-0.5">
          <TopBarLink href="/docs">Docs</TopBarLink>
          <TopBarLink href="/?q=" label="Search runs">
            <Search className="h-4 w-4" />
          </TopBarLink>
          <TopBarLink
            href={SETTINGS_ROUTE}
            active={pathname.startsWith(SETTINGS_ROUTE)}
            label="Settings"
          >
            <Settings className="h-4 w-4" />
          </TopBarLink>
          {user && (
            <Link
              href={SETTINGS_ROUTE}
              aria-label={`Account: ${user}`}
              title={user}
              className="ml-1.5 flex h-7 w-7 items-center justify-center rounded-full bg-zinc-800 text-[11px] font-medium text-zinc-200 uppercase hover:bg-zinc-700"
            >
              {user.slice(0, 2)}
            </Link>
          )}
        </div>
      </header>}

      {process.env.NEXT_PUBLIC_DEMO_REQUEST && <DemoBar />}

      {/* Sample Data Preview Banner */}
      {isSampleMode && (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-amber-500/25 bg-amber-950/25 px-4 py-2 text-xs text-amber-100">
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <Badge
              variant="outline"
              className="border-amber-400/40 bg-amber-500/15 font-mono text-[10px] text-amber-200"
            >
              Sample Data Preview
            </Badge>
            <span className={cn("text-zinc-200", isChat && "hidden sm:inline")}>
              Exploring interactive sample data with no live Control Plane backend connected.
              Self-host with <code className="rounded bg-zinc-900/90 px-1 py-0.5 font-mono text-[11px] text-emerald-300">specfoundry serve</code> to run live agents.
            </span>
          </div>
          <Link
            href="/docs"
            className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-1 text-xs font-medium text-emerald-200 transition-colors hover:bg-emerald-500/25 hover:text-white"
          >
            <BookOpen className="h-3.5 w-3.5" />
            Read Docs
            <ArrowUpRight className="h-3 w-3" />
          </Link>
        </div>
      )}

      {authState?.signInNotSetUp && (
        <div
          role="alert"
          className="shrink-0 border-b border-amber-500/30 bg-amber-950/40 px-4 py-1.5 text-xs text-amber-200"
        >
          Sign-in is off. Anyone who can reach this server can start runs and read your code.{" "}
          <Link href="/docs/self-hosting/security-and-networking#when-no-keys-are-set" className="underline hover:text-white">
            Turn it on
          </Link>
        </div>
      )}

      {/* Status Banner */}
      {banner && (
        <div className="flex shrink-0 items-center justify-between border-b border-emerald-500/20 bg-emerald-950/35 px-4 py-1.5 text-xs text-emerald-200">
          <span>{banner}</span>
          <button
            type="button"
            className="font-mono text-[11px] text-emerald-300/80 hover:text-white"
            onClick={() => setBanner(null)}
          >
            dismiss
          </button>
        </div>
      )}

      {error && (
        <div className="flex shrink-0 items-center justify-between border-b border-rose-500/30 bg-rose-950/40 px-4 py-1.5 text-xs text-rose-200">
          <span>{error}</span>
          <button
            type="button"
            className="font-mono text-[11px] text-rose-300 hover:text-white"
            onClick={() => setError(null)}
          >
            dismiss
          </button>
        </div>
      )}

      {/* Main Content */}
      <main className={cn("min-h-0 flex-1 lg:overflow-hidden", isChat && "overflow-hidden")}>{children}</main>
    </div>
  );
}
