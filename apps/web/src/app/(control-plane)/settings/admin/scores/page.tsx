"use client";

import { useControlPlane } from "@/app/provider";
import { ScoreExplorer } from "@/features/scores/components/score-explorer";
import { useScores } from "@/features/scores/hooks/use-scores";
import { AdminDataState } from "../../../_components/admin-data-state";

export default function ScoresPage() {
  const { isSampleMode, snapshotRevision, loadSnapshot, inspectTask } = useControlPlane();
  const { data, error } = useScores({ isSampleMode, revision: snapshotRevision });

  return (
    <div className="h-full overflow-y-auto">
      {data ? (
        <ScoreExplorer data={data} onInspectTask={inspectTask} />
      ) : (
        <AdminDataState error={error} onRetry={() => void loadSnapshot()} />
      )}
    </div>
  );
}
