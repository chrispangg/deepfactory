import { ArrowLeft, ExternalLink, Maximize2, Minimize2, X } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { useWorkspaceView } from "@/components/workspace-view";
import { Button } from "@/components/ui/button";
import { chatRoute } from "@/lib/control-plane-routes";

export function WorkerInspectorDrawer({
  targetId,
  title,
  isExpanded,
  onToggleExpand,
  onBack,
  onClose,
  children,
}: {
  targetId: string;
  title?: string;
  isExpanded: boolean;
  onToggleExpand: () => void;
  onBack: () => void;
  onClose: () => void;
  children: ReactNode;
}) {
  const { docked } = useWorkspaceView();
  return (
    <section aria-label="Worker inspector" className="flex h-full min-h-0 flex-col">
      <header className="flex h-12 shrink-0 items-center gap-1 border-b border-border px-2">
        <Button
          type="button"
          size="icon"
          variant="ghost"
          className="text-muted-foreground"
          aria-label="Back to workers list"
          title="Back to workers list"
          onClick={onBack}
        >
          <ArrowLeft />
        </Button>
        <div className="min-w-0 flex-1 pr-1">
          <h2 className="truncate font-sans text-xs font-medium text-foreground">
            {title || targetId}
          </h2>
          <p className="truncate font-mono text-[10px] text-muted-foreground">{targetId}</p>
        </div>
        <Button
          asChild
          size="xs"
          variant="ghost"
          className="shrink-0 font-mono text-[11px] text-muted-foreground hover:text-foreground"
        >
          <Link href={chatRoute(targetId)} title="Open full chat">
            <span className="max-sm:sr-only">Open full chat</span>
            <ExternalLink className="size-3" aria-hidden />
          </Link>
        </Button>
        {docked && (
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="text-muted-foreground"
            aria-label={isExpanded ? "Show Factory Manager chat" : "Expand worker inspector"}
            title={isExpanded ? "Show Factory Manager chat" : "Expand worker inspector"}
            onClick={onToggleExpand}
          >
            {isExpanded ? <Minimize2 /> : <Maximize2 />}
          </Button>
        )}
        <Button
          type="button"
          size="icon"
          variant="ghost"
          className="text-muted-foreground"
          aria-label="Close worker inspector"
          title="Close (Esc)"
          onClick={onClose}
        >
          <X />
        </Button>
      </header>
      <div className="min-h-0 flex-1">{children}</div>
    </section>
  );
}
