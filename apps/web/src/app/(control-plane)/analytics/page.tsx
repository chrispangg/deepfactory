"use client";

import { useControlPlane } from "@/app/provider";
import { SpendAnalyticsView } from "@/features/analytics/components/spend-analytics-view";

export default function AnalyticsPage() {
  const { isSampleMode } = useControlPlane();

  return (
    <div className="h-full overflow-y-auto">
      <SpendAnalyticsView isSampleMode={isSampleMode} />
    </div>
  );
}
