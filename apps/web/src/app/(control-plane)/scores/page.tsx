"use client";

import { useControlPlane } from "@/app/provider";
import { ScoreExplorer } from "@/features/scores/components/score-explorer";

export default function ScoresPage() {
  const { scoresData, inspectTask } = useControlPlane();

  return (
    <div className="h-full overflow-y-auto">
      <ScoreExplorer data={scoresData} onInspectTask={inspectTask} />
    </div>
  );
}
