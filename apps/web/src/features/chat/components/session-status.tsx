import { Circle, CircleAlert, CircleCheck, CircleDashed, CircleX, Clock3, Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";
import type { SessionStatus } from "../utils/session-navigation";

const statuses = {
  succeeded: { label: "Succeeded", icon: CircleCheck, color: "text-status-ok" },
  failed: { label: "Failed", icon: CircleX, color: "text-status-fail" },
  cancelled: { label: "Cancelled", icon: CircleX, color: "text-muted-foreground" },
  approval: { label: "Needs approval", icon: CircleAlert, color: "text-status-warn" },
  running: { label: "Running", icon: Loader2, color: "text-signal-text" },
  pending: { label: "Pending", icon: Clock3, color: "text-muted-foreground" },
  idle: { label: "Idle", icon: Circle, color: "text-muted-foreground" },
  planned: { label: "Planned", icon: CircleDashed, color: "text-muted-foreground" },
};

export function sessionStatusLabel(status: SessionStatus) {
  return statuses[status].label;
}

export function SessionStatusIcon({
  status,
  withLabel,
}: {
  status: SessionStatus;
  withLabel?: boolean;
}) {
  const { icon: Icon, label, color } = statuses[status];
  return (
    <span title={label} className={cn("inline-flex shrink-0 items-center gap-1.5 text-xs", color)}>
      <Icon aria-hidden className={cn("size-4", status === "running" && "motion-safe:animate-spin")} />
      <span className={withLabel ? undefined : "sr-only"}>{label}</span>
    </span>
  );
}
