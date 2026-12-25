import { Loader2 } from "lucide-react";
import { type ReactNode, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { getBlueprintSteps, getStageNames } from "@/lib/stages";
import type { BlueprintGraphPayload } from "@/types/api";
import type { RepoFactoryState } from "../utils/run-options";

const MAX_NAMED_STEPS = 6;
const TEXT_CLASS = "border-t border-border px-4 py-2.5 text-xs text-muted-foreground";

export function describeRepoBlueprint(graph: BlueprintGraphPayload): string {
  const steps = getBlueprintSteps(graph).map((step) => step.label);
  const count = getStageNames(graph).length;
  const approvals = graph.nodes.filter((node) => node.gates.length > 0).length;
  const stages = `${count} ${count === 1 ? "stage" : "stages"}`;
  const route =
    steps.length > MAX_NAMED_STEPS
      ? stages
      : `${new Intl.ListFormat("en-GB").format(steps)}: ${stages}`;
  return `This repo's Blueprint goes through ${route}${
    approvals > 0 ? `, and ${approvals} may stop for your approval` : ""
  }.`;
}

function Problems({ items }: { items: string[] }) {
  return (
    <ul className="mt-1.5 list-disc space-y-1 pl-5 break-words">
      {items.map((item) => (
        <li key={item}>{item}</li>
      ))}
    </ul>
  );
}

/** Says which factory a run in the chosen repo uses, or why it can't start. */
export function RepoFactoryNote({
  state: { check, usesServer },
  isBlueprint,
  agentNote,
  serverNote,
  onChooseServer,
  onCheckAgain,
  renderGraph,
}: {
  state: RepoFactoryState;
  isBlueprint: boolean;
  /** Which agents and models the run uses. */
  agentNote: string;
  /** What a run with the server's factory does. */
  serverNote: string;
  onChooseServer: () => void;
  onCheckAgain: () => void;
  renderGraph: (graph: BlueprintGraphPayload) => ReactNode;
}) {
  const [isGraphOpen, setIsGraphOpen] = useState(false);

  if (!check) {
    return (
      <p role="status" className={`flex items-center gap-2 ${TEXT_CLASS}`}>
        <Loader2 className="size-3.5 animate-spin text-signal-text" aria-hidden />
        Reading this repo&apos;s factory
      </p>
    );
  }
  if (check.kind === "no-branch") {
    return (
      <p role="alert" className="border-t border-status-fail/35 bg-status-fail-surface px-4 py-2.5 text-xs text-status-fail">
        {check.branch
          ? `This repo has no branch called ${check.branch}.`
          : "This repo is empty, so there's nothing to work on."}
      </p>
    );
  }
  if ((check.kind === "invalid" || check.kind === "unreadable") && !usesServer) {
    return (
      <div role="alert" className="border-t border-status-fail/35 bg-status-fail-surface px-4 py-3 text-xs text-foreground">
        <p className="font-mono font-medium text-status-fail">
          {check.kind === "invalid"
            ? "This repo's factory can't run here:"
            : "This repo's factory couldn't be read:"}
        </p>
        <Problems items={check.problems} />
        <div className="mt-3 flex flex-wrap gap-2">
          <Button type="button" variant="outline" size="sm" onClick={onChooseServer}>
            Use the server&apos;s factory for this run
          </Button>
          <Button type="button" variant="ghost" size="sm" onClick={onCheckAgain}>
            Check again
          </Button>
        </div>
      </div>
    );
  }
  if (check.kind !== "ok") {
    const reason =
      check.kind === "none"
        ? "This repo has no factory of its own, so this run uses the server's."
        : check.kind === "unknown-repo"
          ? "This run uses the server's factory. To use a repo's own, enter it as owner/name."
          : "This run uses the server's factory.";
    return <p className={`break-words ${TEXT_CLASS}`}>{`${reason} ${serverNote}`}</p>;
  }

  const hasBlueprint = getStageNames(check.blueprintGraph).length > 0;
  return (
    <div className={TEXT_CLASS}>
      <p className="break-words">
        {isBlueprint ? describeRepoBlueprint(check.blueprintGraph) : "This run uses this repo's own factory."}{" "}
        {agentNote}
        {hasBlueprint && (
          <>
            {" "}
            <button
              type="button"
              onClick={() => setIsGraphOpen(true)}
              className="font-mono text-foreground underline decoration-signal underline-offset-4 hover:text-signal-text"
            >
              {isBlueprint ? "See it" : "See its Blueprint"}
            </button>
          </>
        )}
      </p>
      {check.notices.length > 0 && (
        <details className="mt-1.5">
          <summary className="w-fit cursor-pointer font-mono hover:text-foreground">
            {check.notices.length === 1 ? "1 note" : `${check.notices.length} notes`} about this factory
          </summary>
          <Problems items={check.notices} />
        </details>
      )}
      <Dialog open={isGraphOpen} onOpenChange={setIsGraphOpen}>
        <DialogContent className="flex h-[85dvh] flex-col sm:max-w-5xl">
          <DialogHeader>
            <DialogTitle>
              The Blueprint in {check.repo.owner}/{check.repo.name}
            </DialogTitle>
            <DialogDescription>
              From {check.branch} at {check.commit.slice(0, 7)}
            </DialogDescription>
          </DialogHeader>
          <div className="min-h-0 flex-1">{renderGraph(check.blueprintGraph)}</div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
