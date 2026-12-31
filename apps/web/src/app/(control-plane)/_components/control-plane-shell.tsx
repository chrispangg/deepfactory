"use client";

import {
  ArrowUpRight,
  BookOpen,
  FolderKanban,
  Loader2,
  PanelLeftOpen,
  RefreshCw,
  Search,
  Settings,
  XCircle,
} from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { type ReactNode, useEffect } from "react";
import { useControlPlane } from "@/app/provider";
import { BrandMark } from "@/components/brand-mark";
import { ThemeToggle } from "@/components/theme-toggle";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { AuthGate } from "@/features/auth/components/auth-gate";
import {
  ADMIN_ROUTES,
  CHAT_PATH,
  MANAGER_PATH,
  HOME_ROUTE,
  ONBOARDING_ROUTE,
  SETTINGS_ROUTE,
} from "@/lib/control-plane-routes";
import { cn } from "@/lib/utils";
import { DemoBar } from "./demo-bar";
import { AppFactorySwitcher } from "./factory-switcher";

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
      className={cn(
        "flex h-8 items-center gap-1.5 rounded-md border-b-2 px-1.5 font-mono text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-signal sm:px-2.5",
        active
          ? "border-signal bg-secondary text-foreground"
          : "border-transparent text-muted-foreground hover:bg-muted hover:text-foreground",
      )}
    >
      {children}
    </Link>
  );
}

export function ControlPlaneShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const {
    isSampleMode,
    authState,
    authChecked,
    requiresLogin,
    handleAuthenticated,
    factoryData,
    coordinatorEnabled,
    loading,
    error,
    setError,
    banner,
    setBanner,
    loadSnapshot,
    onboarding,
  } = useControlPlane();

  const normalizedPathname = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  const isOnboarding = normalizedPathname === ONBOARDING_ROUTE;

  // First-run routing: an admin who has not finished or skipped setup is sent to the wizard.
  // `in_progress` counts as unfinished even after a key is stored (required becomes false then),
  // so an abandoned wizard still resumes. `/settings/admin/providers` is exempt so an admin who
  // navigates straight there is never bounced. Non-admins and servers with credentials never
  // satisfy this because the server only sets `required` / `in_progress` routing for admins.
  const wizardPending =
    !isSampleMode &&
    authChecked &&
    !requiresLogin &&
    onboarding !== null &&
    onboarding.canManage &&
    (onboarding.required || onboarding.status === "in_progress");
  const redirectingToOnboarding =
    wizardPending &&
    normalizedPathname !== ONBOARDING_ROUTE &&
    normalizedPathname !== ADMIN_ROUTES.providers;

  useEffect(() => {
    if (redirectingToOnboarding) router.replace(ONBOARDING_ROUTE);
  }, [redirectingToOnboarding, router]);

  if (!authChecked) {
    return (
      <div className="flex h-screen items-center justify-center bg-background text-muted-foreground">
        <div className="flex items-center gap-2.5 font-mono text-xs">
          <Loader2 className="h-4 w-4 animate-spin text-signal-text" />
          Connecting to DeepFactory Control Plane...
        </div>
      </div>
    );
  }

  if (requiresLogin) {
    return <AuthGate onAuthenticated={handleAuthenticated} initialAuth={authState} />;
  }

  if (loading && !factoryData) {
    return (
      <div className="flex h-screen items-center justify-center bg-background text-muted-foreground">
        <div className="flex items-center gap-2.5 font-mono text-xs">
          <Loader2 className="h-4 w-4 animate-spin text-signal-text" />
          Connecting to DeepFactory Control Plane...
        </div>
      </div>
    );
  }

  if (error && !factoryData) {
    return (
      <div className="flex h-screen items-center justify-center bg-background p-6 text-foreground">
        <div className="max-w-md space-y-3 rounded-md border border-status-fail/50 bg-status-fail-surface p-5">
          <div className="flex items-center gap-2 font-mono text-sm font-semibold text-status-fail">
            <XCircle className="h-4 w-4" />
            Control Plane API unreachable
          </div>
          <p className="text-xs leading-relaxed text-foreground/90">{error}</p>
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant="outline" onClick={() => void loadSnapshot()}>
              <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
              Retry Connection
            </Button>
            <Button asChild size="sm" variant="ghost">
              <Link href="/docs">
                <BookOpen className="mr-1.5 h-3.5 w-3.5 text-signal-text" />
                Open Docs
              </Link>
            </Button>
          </div>
        </div>
      </div>
    );
  }

  if (redirectingToOnboarding) {
    return (
      <div className="flex h-screen items-center justify-center bg-background text-muted-foreground">
        <div className="flex items-center gap-2.5 font-mono text-xs">
          <Loader2 className="h-4 w-4 animate-spin text-signal-text" />
          Setting up DeepFactory...
        </div>
      </div>
    );
  }

  const user = authState?.authenticated ? (authState.name ?? authState.user) : null;
  const isHome = normalizedPathname === HOME_ROUTE;
  // Chat and Factory Manager have their own header and sidebar, and scroll internally. Home uses
  // the same sidebar on desktop; its shell header stays only for phone widths.
  const isChat = pathname.startsWith(CHAT_PATH) || pathname.startsWith(MANAGER_PATH);
  // The onboarding wizard is full-screen too: no header, no page chrome.
  const isFullScreen = isChat || isHome || isOnboarding;

  return (
    <div
      className={cn(
        "flex flex-col bg-background text-foreground",
        isFullScreen
          ? "h-dvh overflow-hidden"
          : "min-h-screen overflow-x-hidden lg:h-screen lg:overflow-hidden",
      )}
    >
      {(!isFullScreen || isHome) && (
        <header
          className={cn(
            "flex h-12 shrink-0 items-center gap-1 border-b border-border bg-background px-2 sm:px-4",
            isHome && "lg:hidden",
          )}
        >
          <Link
            href={HOME_ROUTE}
            className="flex shrink-0 items-center gap-2 rounded-md px-1 py-1 outline-none focus-visible:ring-2 focus-visible:ring-signal"
          >
            <BrandMark size={20} />
            <span className="font-display text-[24px] text-foreground">DeepFactory</span>
          </Link>

          <div className="ml-auto flex items-center gap-0.5 sm:gap-1">
            {coordinatorEnabled && !isOnboarding && !process.env.NEXT_PUBLIC_DEMO_REQUEST && (
              <div className="hidden sm:block">
                <AppFactorySwitcher variant="topbar" />
              </div>
            )}
            {isHome && (
              <button
                type="button"
                aria-label="Show runs sidebar"
                title="Show runs sidebar"
                onClick={() =>
                  window.dispatchEvent(new Event("deepfactory:open-mobile-sidebar"))
                }
                className="flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-signal"
              >
                <PanelLeftOpen className="h-4 w-4" aria-hidden />
              </button>
            )}
            {coordinatorEnabled && !process.env.NEXT_PUBLIC_DEMO_REQUEST && (
              <TopBarLink
                href={MANAGER_PATH}
                active={pathname.startsWith(MANAGER_PATH)}
                label="Factory Manager"
              >
                <FolderKanban className="h-4 w-4 sm:hidden" aria-hidden />
                <span className="hidden sm:inline">Factory Manager</span>
              </TopBarLink>
            )}
            <TopBarLink href="/?q=" label="Search runs">
              <Search className="h-4 w-4" />
            </TopBarLink>
            {!isHome && (
              <>
                <TopBarLink href="/docs">Docs</TopBarLink>
                <TopBarLink
                  href={SETTINGS_ROUTE}
                  active={pathname.startsWith(SETTINGS_ROUTE)}
                  label="Settings"
                >
                  <Settings className="h-4 w-4" />
                </TopBarLink>
                <ThemeToggle />
                {user && (
                  <Link
                    href={SETTINGS_ROUTE}
                    aria-label={`Account: ${user}`}
                    title={user}
                    className="ml-1 flex h-7 w-7 items-center justify-center rounded-md border border-border bg-secondary font-mono text-[11px] font-medium text-foreground uppercase hover:border-foreground"
                  >
                    {user.slice(0, 2)}
                  </Link>
                )}
              </>
            )}
          </div>
        </header>
      )}

      {process.env.NEXT_PUBLIC_DEMO_REQUEST && <DemoBar />}

      {/* Sample Data Preview Banner */}
      {isSampleMode && (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-status-warn/40 bg-status-warn-surface px-4 py-2 text-xs text-foreground">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Badge
              variant="outline"
              className="border-status-warn/50 bg-background/70 font-mono text-[10px] text-status-warn"
            >
              Sample Data Preview
            </Badge>
            <span className={cn("text-foreground/90", isChat && "hidden sm:inline")}>
              Exploring interactive sample data with no live Control Plane backend connected.
              Self-host with{" "}
              <code className="rounded-md border border-border bg-background px-1 py-0.5 font-mono text-[11px] text-foreground">
                deepfactory serve
              </code>{" "}
              to run live agents.
            </span>
          </div>
          <Link
            href="/docs"
            className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1 font-mono text-xs font-medium text-foreground transition-colors hover:border-signal hover:text-signal-text"
          >
            <BookOpen className="h-3.5 w-3.5" />
            Read Docs
            <ArrowUpRight className="h-3 w-3" />
          </Link>
        </div>
      )}

      {!isOnboarding && authState?.signInNotSetUp && (
        <div
          role="alert"
          className="shrink-0 border-b border-status-warn/40 bg-status-warn-surface px-4 py-1.5 font-mono text-xs text-status-warn"
        >
          Sign-in is off. Anyone who can reach this server can start runs and read your code.{" "}
          <Link
            href="/docs/self-hosting/security-and-networking#when-no-keys-are-set"
            className="underline underline-offset-4 hover:text-foreground"
          >
            Turn it on
          </Link>
        </div>
      )}

      {/* No provider configured: persistent for admins until a key is added (stored or env). */}
      {!isSampleMode && !isOnboarding && onboarding?.showBanner && (
        <div
          role="status"
          data-slot="no-provider-banner"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-status-warn/40 bg-status-warn-surface px-4 py-1.5 font-mono text-xs text-status-warn"
        >
          <span>
            No model provider is configured. Runs use the practice agent, and agents can&apos;t
            call models until you add a key.
          </span>
          <Link
            href={ADMIN_ROUTES.providers}
            className="shrink-0 underline underline-offset-4 hover:text-foreground"
          >
            Configure providers
          </Link>
        </div>
      )}

      {/* Status Banner */}
      {banner && (
        <div className="flex shrink-0 items-center justify-between border-b border-status-ok/35 bg-status-ok-surface px-4 py-1.5 font-mono text-xs text-status-ok">
          <span>{banner}</span>
          <button
            type="button"
            className="font-mono text-[11px] underline-offset-4 hover:underline"
            onClick={() => setBanner(null)}
          >
            dismiss
          </button>
        </div>
      )}

      {error && (
        <div className="flex shrink-0 items-center justify-between border-b border-status-fail/40 bg-status-fail-surface px-4 py-1.5 font-mono text-xs text-status-fail">
          <span>{error}</span>
          <button
            type="button"
            className="font-mono text-[11px] underline-offset-4 hover:underline"
            onClick={() => setError(null)}
          >
            dismiss
          </button>
        </div>
      )}

      {/* Main Content */}
      <main className={cn("min-h-0 flex-1 lg:overflow-hidden", isFullScreen && "overflow-hidden")}>
        {children}
      </main>
    </div>
  );
}
