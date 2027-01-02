"use client";

import {
  ArrowLeft,
  Award,
  Bell,
  BookOpen,
  Building2,
  BarChart3,
  FlaskConical,
  Gauge,
  KeyRound,
  KeySquare,
  type LucideIcon,
  Server,
  ShieldCheck,
  User,
  Users,
} from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useControlPlane } from "@/app/provider";
import { BrandMark } from "@/components/brand-mark";
import { ThemeToggle } from "@/components/theme-toggle";
import {
  ACCESS_ROUTE,
  ADMIN_ROUTES,
  AUDIT_ROUTE,
  HOME_ROUTE,
  NOTIFICATIONS_ROUTE,
  SETTINGS_ROUTE,
} from "@/lib/control-plane-routes";
import { cn } from "@/lib/utils";

interface NavItem {
  href: string;
  label: string;
  icon: LucideIcon;
  adminOnly?: boolean;
}

const SECTIONS: { title: string; items: NavItem[] }[] = [
  {
    title: "Settings",
    items: [
      { href: SETTINGS_ROUTE, label: "Account", icon: User },
      { href: NOTIFICATIONS_ROUTE, label: "Notifications", icon: Bell },
      { href: AUDIT_ROUTE, label: "Audit", icon: ShieldCheck },
      { href: ACCESS_ROUTE, label: "Factories & access", icon: Building2 },
    ],
  },
  {
    title: "Admin",
    items: [
      { href: ADMIN_ROUTES.users, label: "Users", icon: Users, adminOnly: true },
      { href: ADMIN_ROUTES.factory, label: "Server factory", icon: Server },
      { href: ADMIN_ROUTES.providers, label: "Providers", icon: KeySquare, adminOnly: true },
      { href: ADMIN_ROUTES.budgets, label: "Budgets & Limits", icon: Gauge, adminOnly: true },
      { href: ADMIN_ROUTES.secrets, label: "Repo secrets", icon: KeyRound, adminOnly: true },
      { href: ADMIN_ROUTES.scores, label: "Scores", icon: Award },
      { href: ADMIN_ROUTES.benchmarks, label: "Benchmarks", icon: FlaskConical },
      { href: ADMIN_ROUTES.analytics, label: "Analytics", icon: BarChart3 },
    ],
  },
];

export function SettingsNav() {
  const pathname = usePathname().replace(/(.)\/$/, "$1");
  const { isSampleMode, authState } = useControlPlane();
  const showAdminOnly = isSampleMode || !authState?.authEnabled || authState.role === "admin";

  return (
    <nav
      aria-label="Settings"
      className="flex max-h-[55dvh] w-full shrink-0 flex-col border-b border-border bg-background font-mono lg:max-h-none lg:h-full lg:w-60 lg:border-r lg:border-b-0"
    >
      <div className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border pr-2 pl-3.5">
        <Link
          href={HOME_ROUTE}
          className="flex shrink-0 items-center gap-2 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-signal"
        >
          <BrandMark size={18} />
          <span className="font-display text-[22px] text-foreground">DeepFactory</span>
        </Link>
        <Link
          href={HOME_ROUTE}
          aria-label="All runs"
          title="All runs"
          className="flex h-8 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-signal"
        >
          <ArrowLeft className="h-3.5 w-3.5" aria-hidden />
          <span className="lg:hidden">All runs</span>
        </Link>
      </div>
      <div className="flex min-h-0 flex-1 flex-wrap content-start items-start gap-x-1 gap-y-1 overflow-y-auto px-2 py-2 lg:flex-col lg:flex-nowrap lg:items-stretch lg:gap-0 lg:py-4">
        {SECTIONS.map((section) => (
          <div
            key={section.title}
            role="group"
            aria-label={section.title}
            className="contents lg:mt-5 lg:flex lg:flex-col lg:gap-0.5"
          >
            <div className="hidden px-2.5 pb-1.5 text-[11px] tracking-wider text-muted-foreground uppercase lg:block">
              {section.title}
            </div>
            {section.items
              .filter((item) => !item.adminOnly || showAdminOnly)
              .map(({ href, label, icon: Icon }) => {
                const active = pathname === href;
                return (
                  <Link
                    key={href}
                    href={href}
                    aria-current={active ? "page" : undefined}
                    className={cn(
                      "flex items-center gap-2.5 rounded-md border-b-2 px-2.5 py-1.5 text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-signal lg:border-b-0 lg:border-l-2",
                      active
                        ? "border-signal bg-secondary font-medium text-foreground"
                        : "border-transparent text-muted-foreground hover:bg-muted hover:text-foreground",
                    )}
                  >
                    <Icon className="hidden h-3.5 w-3.5 lg:block" aria-hidden />
                    {label}
                  </Link>
                );
              })}
          </div>
        ))}
      </div>
      <div className="flex shrink-0 items-center gap-1 border-t border-border p-2">
        <Link
          href="/docs"
          className="flex h-8 items-center gap-2 rounded-md px-2 text-xs text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-signal"
        >
          <BookOpen className="size-3.5 text-muted-foreground" aria-hidden />
          Docs
        </Link>
        <div className="ml-auto flex items-center gap-0.5">
          <ThemeToggle />
        </div>
      </div>
    </nav>
  );
}
