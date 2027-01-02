import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/** The top of a Simple workspace page, with room for one primary action. */
export function WorkspaceHeading({
  title,
  children,
  className,
}: {
  title: string;
  children?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("flex shrink-0 items-center justify-between gap-2", className)}>
      <h1 className="text-[22px] font-semibold tracking-tight sm:text-[26px]">{title}</h1>
      {children}
    </div>
  );
}
