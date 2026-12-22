"use client";

import {
  Activity,
  ArrowUpRight,
  Award,
  BarChart3,
  BookOpen,
  Bot,
  FileCode2,
  FlaskConical,
  GitBranch,
  Inbox,
  Loader2,
  LogOut,
  Play,
  RefreshCw,
  Sparkles,
  User,
  Workflow,
  XCircle,
} from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { useControlPlane } from "@/app/provider";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { AuthGate } from "@/features/auth/components/auth-gate";
import { RunTaskDialog } from "@/features/blueprints/components/run-task-dialog";
import { LaunchAgentDialog } from "@/features/runs/components/launch-agent-dialog";

export function ControlPlaneShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const {
    isSampleMode,
    authState,
    authChecked,
    requiresLogin,
    loggingOut,
    handleAuthenticated,
    handleLogout,
    factoryData,
    stateStoreName,
    cloudRuns,
    scoresData,
    benchmarksData,
    stageNames,
    selectedTaskId,
    showAllGates,
    runDialogOpen,
    setRunDialogOpen,
    launchAgentOpen,
    setLaunchAgentOpen,
    sseConnected,
    loading,
    error,
    setError,
    banner,
    setBanner,
    activeCloudRunCount,
    openGateCount,
    loadSnapshot,
    handleCreateTask,
    handleCreateCloudRun,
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

  const factory = factoryData!.factory;
  const isRunsActive = pathname === "/" || pathname.startsWith("/runs");
  const isBlueprintsActive = pathname.startsWith("/blueprints");
  const isGatesActive = pathname.startsWith("/gates");
  const isScoresActive = pathname.startsWith("/scores");
  const isBenchmarksActive = pathname.startsWith("/benchmarks");
  const isAnalyticsActive = pathname.startsWith("/analytics");
  const isStudioActive = pathname.startsWith("/studio");

  return (
    <div className="flex min-h-screen flex-col overflow-x-hidden bg-zinc-950 text-zinc-100 lg:h-screen lg:overflow-hidden">
      {/* Top Bar */}
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-2.5 border-b border-zinc-800/90 bg-zinc-950 px-3 py-2.5 sm:px-4">
        <div className="flex min-w-0 items-center gap-2.5 sm:gap-3">
          <Link href="/runs" className="flex items-center gap-2">
            <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-emerald-500/15 border border-emerald-500/35 text-emerald-400">
              <Workflow className="h-4 w-4" />
            </div>
            <span className="font-semibold tracking-tight text-sm text-zinc-100">SpecFoundry</span>
          </Link>
          <Separator orientation="vertical" className="h-5 bg-zinc-800" />
          <div className="flex min-w-0 items-center gap-2">
            <span className="truncate font-mono text-xs font-medium text-zinc-200">
              {factory.name}
            </span>
            <Badge
              variant="outline"
              className="hidden sm:inline-flex font-mono text-[10px] text-zinc-400 border-zinc-800"
            >
              spec v{factory.schemaVersion}
            </Badge>
          </div>
        </div>

        {/* Navigation Tabs */}
        <nav className="order-3 flex w-full max-w-full items-center gap-1 overflow-x-auto rounded-lg border border-zinc-800 bg-zinc-900/70 p-1 sm:order-none sm:w-auto">
          <Button
            asChild
            size="sm"
            variant={isRunsActive ? "secondary" : "ghost"}
            className="h-7 shrink-0 px-3 text-xs"
          >
            <Link href="/runs">
              <Bot className="mr-1.5 h-3.5 w-3.5" />
              Cloud Runs
              {activeCloudRunCount > 0 ? (
                <span className="ml-1.5 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-sky-400 px-1 font-mono text-[10px] font-bold text-zinc-950">
                  {activeCloudRunCount}
                </span>
              ) : cloudRuns.length > 0 ? (
                <span className="ml-1.5 font-mono text-[10px] text-zinc-400">
                  ({cloudRuns.length})
                </span>
              ) : null}
            </Link>
          </Button>

          <Button
            asChild
            size="sm"
            variant={isBlueprintsActive ? "secondary" : "ghost"}
            className="h-7 shrink-0 px-3 text-xs"
          >
            <Link href="/blueprints">
              <GitBranch className="mr-1.5 h-3.5 w-3.5" />
              Blueprint
            </Link>
          </Button>

          <Button
            asChild
            size="sm"
            variant={isGatesActive ? "secondary" : "ghost"}
            className="h-7 shrink-0 px-3 text-xs"
          >
            <Link href="/gates">
              <Inbox className="mr-1.5 h-3.5 w-3.5" />
              Gate Inbox
              {openGateCount > 0 && (
                <span className="ml-1.5 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-amber-400 px-1 font-mono text-[10px] font-bold text-zinc-950">
                  {openGateCount}
                </span>
              )}
            </Link>
          </Button>

          <Button
            asChild
            size="sm"
            variant={isScoresActive ? "secondary" : "ghost"}
            className="h-7 shrink-0 px-3 text-xs"
          >
            <Link href="/scores">
              <Award className="mr-1.5 h-3.5 w-3.5" />
              Scores
              {scoresData && scoresData.summary.total > 0 && (
                <span className="ml-1.5 font-mono text-[10px] text-zinc-400">
                  ({scoresData.summary.total})
                </span>
              )}
            </Link>
          </Button>

          <Button
            asChild
            size="sm"
            variant={isBenchmarksActive ? "secondary" : "ghost"}
            className="h-7 shrink-0 px-3 text-xs"
          >
            <Link href="/benchmarks">
              <FlaskConical className="mr-1.5 h-3.5 w-3.5" />
              Benchmarks
              {benchmarksData && benchmarksData.suites.length > 0 && (
                <span className="ml-1.5 font-mono text-[10px] text-zinc-400">
                  ({benchmarksData.suites.length})
                </span>
              )}
            </Link>
          </Button>

          <Button
            asChild
            size="sm"
            variant={isAnalyticsActive ? "secondary" : "ghost"}
            className="h-7 shrink-0 px-3 text-xs"
          >
            <Link href="/analytics">
              <BarChart3 className="mr-1.5 h-3.5 w-3.5" />
              Analytics
            </Link>
          </Button>

          <Button
            asChild
            size="sm"
            variant={isStudioActive ? "secondary" : "ghost"}
            className="h-7 shrink-0 px-3 text-xs"
          >
            <Link href="/studio">
              <FileCode2 className="mr-1.5 h-3.5 w-3.5" />
              Studio
            </Link>
          </Button>
        </nav>

        {/* Right Controls */}
        <div className="flex items-center gap-2">
          {isSampleMode ? (
            <span className="hidden sm:inline-flex items-center gap-1.5 rounded-full border border-amber-500/35 bg-amber-500/10 px-2.5 py-1 font-mono text-[10px] text-amber-200">
              <Sparkles className="h-3 w-3 text-amber-300" />
              Sample Preview
            </span>
          ) : (
            <span
              className={`hidden sm:inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 font-mono text-[10px] ${
                sseConnected
                  ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                  : "border-zinc-800 bg-zinc-900 text-zinc-400"
              }`}
            >
              <Activity className="h-3 w-3" />
              {sseConnected ? "SSE Live" : "Polling"}
            </span>
          )}
          <Button
            asChild
            size="sm"
            variant="ghost"
            className="h-8 px-2.5 text-xs text-zinc-300 hover:bg-zinc-900 hover:text-zinc-100"
          >
            <Link href="/docs">
              <BookOpen className="mr-1.5 h-3.5 w-3.5 text-emerald-400" />
              Docs
            </Link>
          </Button>
          <Button
            size="icon"
            variant="ghost"
            className="h-8 w-8 text-zinc-400 hover:text-zinc-100"
            aria-label="Refresh state"
            onClick={() => void loadSnapshot(selectedTaskId, showAllGates)}
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </Button>
          <Button
            size="sm"
            variant="outline"
            className="h-8 border-zinc-700 bg-zinc-900 text-xs text-zinc-100 hover:bg-zinc-800"
            onClick={() => setLaunchAgentOpen(true)}
          >
            <Bot className="mr-1.5 h-3.5 w-3.5 text-emerald-400" />
            Launch Agent
          </Button>
          <Button
            size="sm"
            className="h-8 bg-emerald-600 text-xs text-white hover:bg-emerald-500"
            onClick={() => setRunDialogOpen(true)}
          >
            <Play className="mr-1.5 h-3.5 w-3.5" />
            Run Task
          </Button>
          {authState?.authEnabled && authState.authenticated && authState.user && (
            <>
              <Separator orientation="vertical" className="h-5 bg-zinc-800" />
              <div className="flex items-center gap-1.5">
                <Badge
                  variant="outline"
                  className="h-7 gap-1.5 border-zinc-700/80 bg-zinc-900/80 px-2 font-mono text-[11px] text-zinc-200"
                >
                  <User className="h-3 w-3 text-emerald-400" />
                  <span>{authState.user}</span>
                  {authState.role && (
                    <span className="text-[10px] text-zinc-400">({authState.role})</span>
                  )}
                </Badge>
                <Button
                  size="icon"
                  variant="ghost"
                  className="h-8 w-8 text-zinc-400 hover:text-zinc-100"
                  aria-label="Sign out"
                  title="Sign out"
                  disabled={loggingOut}
                  onClick={() => void handleLogout()}
                >
                  <LogOut className="h-3.5 w-3.5" />
                </Button>
              </div>
            </>
          )}
        </div>
      </header>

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
            <span className="text-zinc-200">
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
      <main className="min-h-0 flex-1 lg:overflow-hidden">{children}</main>

      <RunTaskDialog
        open={runDialogOpen}
        onOpenChange={setRunDialogOpen}
        stageNames={stageNames}
        stateStoreLabel={stateStoreName}
        onSubmit={handleCreateTask}
      />

      <LaunchAgentDialog
        open={launchAgentOpen}
        onOpenChange={setLaunchAgentOpen}
        factory={factory}
        onSubmit={handleCreateCloudRun}
      />
    </div>
  );
}
