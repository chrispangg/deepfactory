"use client";

import {
  Award,
  BarChart3,
  FileCode2,
  FlaskConical,
  FolderKanban,
  Inbox,
  KeyRound,
  KeySquare,
  type LucideIcon,
  Server,
  User,
  Workflow,
} from "lucide-react";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { Suspense } from "react";
import {
  filterControlPlaneNav,
  isNavItemActive,
  type NavGroupId,
  type NavLinkItem,
} from "@/lib/control-plane-nav";
import { cn } from "@/lib/utils";

const ITEM_ICONS: Record<string, LucideIcon> = {
  home: Inbox,
  workspaces: FolderKanban,
  "server-factory": Server,
  blueprint: Workflow,
  "factory-files": FileCode2,
  quality: Award,
  scores: Award,
  benchmarks: FlaskConical,
  analytics: BarChart3,
  account: User,
  providers: KeySquare,
  secrets: KeyRound,
};

interface ControlPlaneNavProps {
  showAdminOnly: boolean;
  showWorkspaces?: boolean;
  /** Group headings for the full sidebar; flattened primary links for the work sidebar. */
  variant?: "sidebar" | "compact";
  groupIds?: NavGroupId[];
  className?: string;
}

interface NavViewProps extends ControlPlaneNavProps {
  pathname?: string;
  search?: string;
}

function NavLinks({
  showAdminOnly,
  showWorkspaces = true,
  variant = "sidebar",
  groupIds,
  className,
  pathname = "",
  search = "",
}: NavViewProps) {
  const groups = filterControlPlaneNav({ showAdminOnly, showWorkspaces })
    .filter((group) => !groupIds || groupIds.includes(group.id))
    .map((group) => ({
      ...group,
      items:
        variant === "compact" ? group.items.filter((item) => item.primary) : group.items,
    }))
    .filter((group) => group.items.length > 0);

  const renderItem = (item: NavLinkItem, isCompact: boolean) => {
    const Icon = ITEM_ICONS[item.id] ?? Server;
    const active = isNavItemActive(item.href, pathname, search);
    return (
      <Link
        key={item.id}
        href={item.href}
        title={item.hint}
        aria-current={active ? "page" : undefined}
        className={cn(
          isCompact
            ? "flex h-8 items-center gap-2.5 rounded-md border-l-2 border-transparent px-2 text-xs text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-signal"
            : "flex items-start gap-2.5 rounded-md border-b-2 px-2.5 py-1.5 text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-signal xl:border-b-0 xl:border-l-2",
          active
            ? isCompact
              ? "border-signal bg-secondary text-foreground hover:bg-secondary"
              : "border-signal bg-secondary font-medium text-foreground"
            : !isCompact &&
                "border-transparent text-muted-foreground hover:bg-muted hover:text-foreground",
        )}
      >
        <Icon
          className={cn(
            "shrink-0 text-muted-foreground",
            isCompact ? "size-3.5" : "hidden size-3.5 xl:mt-0.5 xl:block",
            active && "text-foreground",
          )}
          aria-hidden
        />
        <span className="min-w-0">
          <span className="block truncate">{item.label}</span>
          {!isCompact && (
            <span
              aria-hidden
              className="hidden truncate font-sans text-[11px] font-normal text-muted-foreground xl:block"
            >
              {item.hint}
            </span>
          )}
        </span>
      </Link>
    );
  };

  if (variant === "compact") {
    return (
      <div className={cn("space-y-0.5", className)}>
        {groups.flatMap((group) => group.items.map((item) => renderItem(item, true)))}
      </div>
    );
  }

  return (
    <div className={cn("space-y-5", className)}>
      {groups.map((group) => (
        <div
          key={group.id}
          role="group"
          aria-label={group.title}
          className="contents xl:flex xl:flex-col xl:gap-0.5"
        >
          <div className="hidden px-2.5 pb-1.5 xl:block">
            <div className="font-mono text-[11px] tracking-wider text-muted-foreground uppercase">
              {group.title}
            </div>
            <div className="mt-0.5 font-sans text-[11px] text-muted-foreground/80">
              {group.hint}
            </div>
          </div>
          {group.items.map((item) => renderItem(item, false))}
        </div>
      ))}
    </div>
  );
}

function NavWithParams(props: ControlPlaneNavProps) {
  const pathname = usePathname();
  const search = useSearchParams().toString();
  return <NavLinks {...props} pathname={pathname} search={search} />;
}

/** Grouped Control Plane navigation used by both the settings sidebar and the work sidebar. */
export function ControlPlaneNav(props: ControlPlaneNavProps) {
  return (
    <Suspense fallback={<NavLinks {...props} />}>
      <NavWithParams {...props} />
    </Suspense>
  );
}
