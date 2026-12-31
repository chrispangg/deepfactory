"use client";

import { Check, ChevronDown, FolderKanban, Lock, Plus, Settings2 } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type {
  OrganizationRecord,
  TeamRecord,
  FactorySummaryItem,
} from "@/types/api";

export function FactorySwitcher({
  factories,
  organizations,
  teams,
  activeFactoryId,
  canCreate,
  variant = "sidebar",
  onSelect,
  onCreate,
  onManage,
}: {
  factories: FactorySummaryItem[];
  organizations: OrganizationRecord[];
  teams: TeamRecord[];
  activeFactoryId: string | null;
  canCreate: boolean;
  variant?: "sidebar" | "topbar";
  onSelect: (factoryId: string) => void;
  onCreate: () => void;
  onManage: () => void;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const active = factories.find((item) => item.factory.id === activeFactoryId)?.factory ?? null;
  const personal = factories.filter((item) => item.factory.kind === "personal");
  const shared = factories.filter((item) => item.factory.kind !== "personal");
  const orgName = (id?: string) => organizations.find((org) => org.id === id)?.name;
  const teamName = (id?: string) => teams.find((team) => team.id === id)?.name;

  const renderItem = (item: FactorySummaryItem) => {
    const ws = item.factory;
    const isActive = ws.id === activeFactoryId;
    const placement =
      ws.kind === "personal"
        ? "Private to you"
        : [orgName(ws.organizationId), teamName(ws.teamId)].filter(Boolean).join(" · ") ||
          "Shared factory";
    return (
      <button
        key={ws.id}
        type="button"
        role="menuitem"
        aria-current={isActive ? "true" : undefined}
        onClick={() => {
          onSelect(ws.id);
          setOpen(false);
        }}
        className={cn(
          "flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-signal",
          isActive ? "bg-secondary text-foreground" : "text-muted-foreground hover:bg-muted hover:text-foreground",
        )}
      >
        {ws.kind === "personal" ? (
          <Lock className="mt-0.5 size-3.5 shrink-0 text-signal-text" aria-hidden />
        ) : (
          <FolderKanban className="mt-0.5 size-3.5 shrink-0" aria-hidden />
        )}
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-1.5">
            <span className="truncate font-sans text-[13px] text-foreground">{ws.name}</span>
            {isActive && <Check className="size-3 shrink-0 text-signal-text" aria-hidden />}
          </span>
          <span className="block truncate font-mono text-[10px] text-muted-foreground">
            {placement}
          </span>
        </span>
      </button>
    );
  };

  const menu = (
    <div
      role="menu"
      aria-label="Switch Factory"
      className={cn(
        "z-50 space-y-2 rounded-md border border-border-strong bg-popover p-2 text-popover-foreground shadow-xl",
        variant === "topbar"
          ? "absolute top-full right-0 mt-1 w-[min(20rem,calc(100vw-1rem))]"
          : "mt-1 w-full",
      )}
    >
      {personal.length > 0 && (
        <div>
          <p className="px-2 pb-1 font-mono text-[10px] tracking-wider text-muted-foreground uppercase">
            Personal Factory
          </p>
          {personal.map(renderItem)}
        </div>
      )}
      <div>
        <p className="px-2 pb-1 font-mono text-[10px] tracking-wider text-muted-foreground uppercase">
          Shared Factories
        </p>
        {shared.length > 0 ? (
          shared.map(renderItem)
        ) : (
          <p className="px-2 py-1 font-mono text-[11px] text-muted-foreground">No shared Factories yet.</p>
        )}
      </div>
      <div className="space-y-0.5 border-t border-border pt-1.5">
        {canCreate && (
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              onCreate();
            }}
            className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left font-mono text-xs text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-signal"
          >
            <Plus className="size-3.5" aria-hidden />
            New Factory
          </button>
        )}
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            setOpen(false);
            onManage();
          }}
          className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left font-mono text-xs text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-signal"
        >
          <Settings2 className="size-3.5" aria-hidden />
          Factories &amp; access
        </button>
      </div>
    </div>
  );

  return (
    <div
      ref={rootRef}
      className={cn("relative", variant === "sidebar" && "px-2 pt-1 pb-2")}
      data-testid={`factory-switcher-${variant}`}
    >
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="Factory switcher"
        title={active ? `Factory: ${active.name}` : "Choose Factory"}
        onClick={() => setOpen((value) => !value)}
        className={cn(
          "flex w-full items-center gap-2 rounded-md border border-border bg-card px-2 py-1.5 text-left font-mono text-xs outline-none transition-colors hover:border-signal focus-visible:ring-2 focus-visible:ring-signal",
          variant === "topbar" && "h-8 w-auto max-w-[10rem] py-0 sm:max-w-[14rem]",
        )}
      >
        {active?.kind === "personal" ? (
          <Lock className="size-3.5 shrink-0 text-signal-text" aria-hidden />
        ) : (
          <FolderKanban className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        )}
        <span className="min-w-0 flex-1 truncate text-foreground">
          {active ? active.name : "Select Factory"}
        </span>
        {active?.kind !== "personal" && active && (
          <span className="hidden rounded-sm border border-border px-1 py-0.5 text-[9px] tracking-wider text-muted-foreground uppercase sm:inline">
            Shared
          </span>
        )}
        <ChevronDown className="size-3 shrink-0 text-muted-foreground" aria-hidden />
      </button>
      {open && menu}
    </div>
  );
}

export function FactorySwitcherSlot({ children }: { children: ReactNode }) {
  return <div className="px-2 pt-2">{children}</div>;
}
