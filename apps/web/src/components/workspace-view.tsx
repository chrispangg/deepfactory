"use client";

import { Check, ChevronDown, Columns3, MonitorSmartphone, Rows2 } from "lucide-react";
import { DropdownMenu } from "radix-ui";
import { createContext, type ReactNode, useContext, useEffect, useState } from "react";
import { browserStorage } from "@/lib/browser-storage";
import { useMediaQuery, WIDE_SCREEN } from "@/lib/use-media-query";
import { cn } from "@/lib/utils";
import { Button } from "./ui/button";

const KEY = "deepfactory:workspace-view";
const options = [
  { id: "auto", name: "Auto", icon: MonitorSmartphone, hint: "Follow this device and window size" },
  { id: "simple", name: "Simple", icon: Rows2, hint: "One conversation or panel at a time" },
  { id: "advanced", name: "Advanced", icon: Columns3, hint: "Keep runs and review panes alongside" },
] as const;
type Preference = (typeof options)[number]["id"];

function preference(value: string | null): Preference {
  return value === "advanced" || value === "simple" ? value : "auto";
}

const ViewContext = createContext<{
  simple: boolean;
  wide: boolean;
  /** Advanced can keep panes beside the reader when there is room. */
  docked: boolean;
  selected: Preference;
  select: (value: string) => void;
} | null>(null);

/** A touch tablet stays in Simple even when landscape is wide enough for desktop panes. */
export function WorkspaceViewProvider({ children }: { children: ReactNode }) {
  const wide = useMediaQuery(WIDE_SCREEN);
  const precisePointer = useMediaQuery("(pointer: fine)");
  const [selected, setSelected] = useState(() => preference(browserStorage.get(KEY)));
  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key === KEY || event.key === null) setSelected(preference(event.newValue));
    };
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, []);
  const select = (value: string) => {
    const next = preference(value);
    setSelected(next);
    browserStorage.set(KEY, next);
  };
  const simple = selected === "auto" ? !(wide && precisePointer) : selected === "simple";
  return (
    <ViewContext.Provider value={{ simple, wide, docked: wide && !simple, selected, select }}>
      {children}
    </ViewContext.Provider>
  );
}

export function useWorkspaceView() {
  const view = useContext(ViewContext);
  if (!view) throw new Error("WorkspaceViewProvider is missing");
  return view;
}

export function WorkspaceViewMenu({ className }: { className?: string }) {
  const { simple, selected, select } = useWorkspaceView();
  const label = simple ? "Simple" : "Advanced";
  const Icon = simple ? Rows2 : Columns3;
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        <Button
          size="sm"
          variant="ghost"
          aria-label={`Workspace view, ${label}`}
          title={`Workspace view · ${selected === "auto" ? "Auto" : label}`}
          className={cn("h-8 gap-2 px-2 font-sans text-xs text-muted-foreground", className)}
        >
          <Icon />
          {label}
          <ChevronDown className="ml-auto size-3" />
        </Button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          align="end"
          sideOffset={6}
          collisionPadding={8}
          className="z-50 max-h-[var(--radix-dropdown-menu-content-available-height)] w-[min(17rem,90vw)] overflow-y-auto rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg"
        >
          <DropdownMenu.Label className="px-2 py-1.5 text-xs font-medium text-muted-foreground">
            Workspace view
          </DropdownMenu.Label>
          <DropdownMenu.RadioGroup value={selected} onValueChange={select}>
            {options.map(({ id, name, icon: OptionIcon, hint }) => (
              <DropdownMenu.RadioItem
                key={id}
                value={id}
                aria-label={name}
                className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-2 text-sm outline-none data-highlighted:bg-muted"
              >
                <OptionIcon aria-hidden className="size-4 shrink-0" />
                <span className="flex-1">
                  {name}
                  <span className="block text-xs text-muted-foreground">{hint}</span>
                </span>
                <DropdownMenu.ItemIndicator>
                  <Check className="size-4 text-signal-text" aria-hidden />
                </DropdownMenu.ItemIndicator>
              </DropdownMenu.RadioItem>
            ))}
          </DropdownMenu.RadioGroup>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
