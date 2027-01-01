"use client";

import {
  ArrowLeft,
  Award,
  Bell,
  Building2,
  BarChart3,
  FlaskConical,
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
      className="flex shrink-0 flex-wrap items-center gap-x-1 gap-y-1 border-b border-border bg-background px-2 py-2 font-mono sm:px-3 xl:w-52 xl:flex-col xl:flex-nowrap xl:items-stretch xl:overflow-y-auto xl:border-r xl:border-b-0 xl:py-4"
    >
      <Link
        href={HOME_ROUTE}
        className="hidden items-center gap-2 rounded-md px-2.5 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground xl:flex"
      >
        <ArrowLeft className="h-3.5 w-3.5" />
        All runs
      </Link>
      {SECTIONS.map((section) => (
        <div
          key={section.title}
          role="group"
          aria-label={section.title}
          className="contents xl:mt-5 xl:flex xl:flex-col xl:gap-0.5"
        >
          <div className="hidden px-2.5 pb-1.5 text-[11px] tracking-wider text-muted-foreground uppercase xl:block">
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
                    "flex items-center gap-2.5 rounded-md border-b-2 px-2.5 py-1.5 text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-signal xl:border-b-0 xl:border-l-2",
                    active
                      ? "border-signal bg-secondary font-medium text-foreground"
                      : "border-transparent text-muted-foreground hover:bg-muted hover:text-foreground",
                  )}
                >
                  <Icon className="hidden h-3.5 w-3.5 xl:block" />
                  {label}
                </Link>
              );
            })}
        </div>
      ))}
    </nav>
  );
}
