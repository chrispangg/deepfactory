"use client";

import {
  ArrowLeft,
  Award,
  BarChart3,
  FlaskConical,
  KeyRound,
  type LucideIcon,
  Server,
  User,
} from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useControlPlane } from "@/app/provider";
import { ADMIN_ROUTES, HOME_ROUTE, SETTINGS_ROUTE } from "@/lib/control-plane-routes";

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
      className="flex shrink-0 flex-wrap items-center gap-x-1 gap-y-1 border-b border-zinc-800/90 px-2 py-2 sm:px-3 xl:w-52 xl:flex-col xl:flex-nowrap xl:items-stretch xl:overflow-y-auto xl:border-r xl:border-b-0 xl:py-4"
    >
      <Link
        href={HOME_ROUTE}
        className="hidden items-center gap-2.5 rounded-md px-2.5 py-1.5 text-[13px] text-zinc-400 transition-colors hover:text-zinc-100 xl:flex"
      >
        <ArrowLeft className="h-4 w-4" />
        All runs
      </Link>
      {SECTIONS.map((section) => (
        <div
          key={section.title}
          role="group"
          aria-label={section.title}
          className="contents xl:mt-5 xl:flex xl:flex-col xl:gap-0.5"
        >
          <div className="hidden px-2.5 pb-1.5 text-xs text-zinc-500 xl:block">{section.title}</div>
          {section.items
            .filter((item) => !item.adminOnly || showAdminOnly)
            .map(({ href, label, icon: Icon }) => {
              const active = pathname === href;
              return (
                <Link
                  key={href}
                  href={href}
                  aria-current={active ? "page" : undefined}
                  className={`flex items-center gap-2.5 rounded-md px-2.5 py-1.5 text-[13px] transition-colors ${
                    active
                      ? "bg-zinc-900 text-zinc-100"
                      : "text-zinc-400 hover:bg-zinc-900/60 hover:text-zinc-100"
                  }`}
                >
                  <Icon className="hidden h-4 w-4 xl:block" />
                  {label}
                </Link>
              );
            })}
        </div>
      ))}
    </nav>
  );
}
