"use client";

import { ArrowDown } from "lucide-react";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { PlanGraph } from "@/components/plan-graph";
import { useMediaQuery } from "@/lib/use-media-query";
import { cn } from "@/lib/utils";
import type {
  ChatSession,
  SessionMap,
  SessionMapNode,
  SessionStatus,
} from "../utils/session-navigation";
import { selectedMapNodeSession } from "../utils/session-navigation";
import { SessionStatusIcon, sessionStatusLabel } from "./session-status";

interface MapProps {
  current: ChatSession;
  onSelect: (session: ChatSession) => void;
}

/** Real nodes show aggregate activity from the graph model; planned nodes keep their planned label. */
function displayStatus(node: SessionMapNode, session: ChatSession): SessionStatus {
  if (session.status === "planned") return "planned";
  return node.status ?? session.status;
}

function VerticalMap({ map, current, onSelect }: MapProps & { map: SessionMap }) {
  const selected = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    selected.current?.scrollIntoView({ block: "nearest" });
  }, [map.id, current.href]);
  const names = new Map(map.nodes.map((node) => [node.id, node.session.label]));
  return (
    <ol className="space-y-2">
      {map.nodes.map((node) => {
        const item = selectedMapNodeSession(node, current);
        const status = displayStatus(node, item);
        const active = current.href === item.href;
        const from = map.edges
          .filter((edge) => edge.target === node.id)
          .map((edge) => names.get(edge.source))
          .join(", ");
        return (
          <li key={node.id}>
            {from && (
              <p className="mb-2 flex items-center gap-2 px-3 text-xs break-words text-muted-foreground">
                <ArrowDown className="size-3.5 shrink-0" aria-hidden />
                {map.source === "blueprint" ? "Under" : map.source === "timing" ? "After" : "From"}{" "}
                {from}
              </p>
            )}
            <button
              ref={active ? selected : undefined}
              type="button"
              data-testid={`workflow-graph-node-${node.id}`}
              data-status={status}
              aria-pressed={active}
              onClick={() => onSelect(item)}
              className={cn(
                "flex w-full items-center gap-3 rounded-md border border-border bg-card px-3 py-2 text-left outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-signal",
                active && "border-signal bg-signal-surface",
              )}
            >
              <SessionStatusIcon status={status} />
              <span className="min-w-0 break-words">
                <span className="block font-medium">{item.label}</span>
                <span className="text-xs text-muted-foreground">
                  {item.subtitle} · {sessionStatusLabel(status)}
                </span>
              </span>
            </button>
          </li>
        );
      })}
    </ol>
  );
}

export function WorkflowMap({ maps, current, onSelect }: MapProps & { maps: SessionMap[] }) {
  const [chosen, setChosen] = useState(current.transcript?.jobId);
  const map = maps.find((entry) => entry.id === chosen) ?? maps[0]!;
  const showGraph = useMediaQuery("(min-width: 48rem)");
  const nodes = useMemo(
    () =>
      map.nodes.map((node) => {
        const session = selectedMapNodeSession(node, current);
        const label = session.label;
        const display = displayStatus(node, session);
        const status = display === "planned" ? "pending" : display;
        const sublabel = [session.subtitle, sessionStatusLabel(display)]
          .filter(Boolean)
          .join(" · ");
        return {
          id: node.id,
          label,
          sublabel,
          status,
          phase: node.phase,
          kind: node.kind,
          note: node.note,
          selected: session.href === current.href,
          ariaLabel: [
            label,
            sublabel,
            node.visits && node.visits.length > 1 && `${node.visits.length} visits`,
          ]
            .filter(Boolean)
            .join(", "),
          onClick: () => onSelect(session),
          testId: `workflow-graph-node-${node.id}`,
        };
      }),
    [map, current, onSelect],
  );

  return (
    <section aria-label={map.title} className="flex min-h-0 min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        {maps.length > 1 && (
          <select
            aria-label="Plan revision"
            value={map.id}
            className="max-w-full rounded-md border border-border bg-card p-1 text-foreground"
            onChange={(event) => setChosen(event.target.value)}
          >
            {maps.map((entry) => (
              <option key={entry.id} value={entry.id}>
                {entry.title}
              </option>
            ))}
          </select>
        )}
        {map.source === "timing"
          ? "Estimated order from step timing. Connections are not confirmed handoffs."
          : map.source === "blueprint"
            ? "Connections show which session started each worker."
            : "Connections show the plan. Select a step to open its session."}
      </div>
      {showGraph ? (
        <div className="h-[60dvh] min-h-0 overflow-hidden rounded-md border border-border">
          <PlanGraph
            key={map.id}
            ariaLabel={`Workflow map, ${map.title}`}
            nodes={nodes}
            edges={map.edges}
            phases={map.phases}
            selectedId={nodes.find((node) => node.selected)?.id}
            legend={
              map.source === "blueprint"
                ? []
                : [
                    { style: "planned", label: "Planned" },
                    { style: "used", label: map.source === "timing" ? "Estimated" : "Used" },
                    { style: "loop", label: "Loop" },
                    { style: "revise", label: "Revise" },
                  ]
            }
          />
        </div>
      ) : (
        <div className="min-h-0 overflow-y-auto overscroll-contain p-0.5">
          <VerticalMap map={map} current={current} onSelect={onSelect} />
        </div>
      )}
    </section>
  );
}
