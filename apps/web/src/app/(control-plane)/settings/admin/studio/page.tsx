"use client";

import { useControlPlane } from "@/app/provider";
import { FactoryStudioView } from "@/features/studio/components/factory-studio-view";

export default function StudioPage() {
  const { isSampleMode, setBanner, loadSnapshot, selectedTaskId, showAllGates } = useControlPlane();

  return (
    <div className="h-full lg:overflow-hidden">
      <FactoryStudioView
        isSampleMode={isSampleMode}
        onFactorySaved={() => {
          setBanner("Factory specification saved & reloaded cleanly.");
          void loadSnapshot(selectedTaskId, showAllGates);
        }}
      />
    </div>
  );
}
