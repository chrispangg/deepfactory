"use client";

import {
  ArrowLeft,
  Award,
  BarChart3,
  FlaskConical,
  KeyRound,
  KeySquare,
  type LucideIcon,
  Server,
  User,
} from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useControlPlane } from "@/app/provider";
import { ADMIN_ROUTES, HOME_ROUTE, SETTINGS_ROUTE } from "@/lib/control-plane-routes";
import { cn } from "@/lib/utils";

interface NavItem {
  href: string;
  label: string;
  icon: LucideIcon;
  adminOnly?: boolean;
}

const SECTIONS: { title: string; items: NavItem[] }[] = [
  { title: "Settings", items: [{ href: SETTINGS_ROUTE, label: "Account", icon: User }] },
  {
    title: "Admin",
    items: [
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
      className="flex shrink-0 flex-wrap items-center gap-x-1 gap-y-1 border-b border-border bg-background px-[var(--df-gutter)] py-2 font-mono xl:w-52 xl:flex-col xl:flex-nowrap xl:items-stretch xl:overflow-y-auto xl:border-r xl:border-b-0 xl:py-4"
    >
      <Link
        href={HOME_ROUTE}
        className="hidden h-[var(--df-control-h)] items-center gap-2 rounded-control px-2.5 text-meta text-muted-foreground transition-colors hover:bg-muted hover:text-foreground xl:flex"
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
          <div className="df-eyebrow hidden px-2.5 pb-1.5 xl:block">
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
                    "flex h-[var(--df-control-h)] items-center gap-2.5 rounded-control border-b-2 px-2.5 text-meta transition-colors outline-none focus-visible:ring-2 focus-visible:ring-signal xl:border-b-0 xl:border-l-2",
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
