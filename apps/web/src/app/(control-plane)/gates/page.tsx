"use client";

import { useControlPlane } from "@/app/provider";
import { GateInbox } from "@/features/gates/components/gate-inbox";

export default function GatesPage() {
  const {
    gates,
    showAllGates,
    setShowAllGates,
    selectedTaskId,
    loadSnapshot,
    handleRespondGate,
    inspectTask,
    submittingGateId,
  } = useControlPlane();

  return (
    <div className="h-full overflow-y-auto">
      <GateInbox
        gates={gates}
        showAll={showAllGates}
        onToggleShowAll={(all) => {
          setShowAllGates(all);
          void loadSnapshot(selectedTaskId, all);
        }}
        onRespondGate={handleRespondGate}
        onInspectTask={inspectTask}
        submittingGateId={submittingGateId}
      />
    </div>
  );
}
