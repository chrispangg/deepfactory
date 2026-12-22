"use client";

import { SpendAnalyticsView } from "@/features/analytics/components/spend-analytics-view";

export default function AnalyticsPage() {
  return (
    <div className="h-full overflow-y-auto">
      <SpendAnalyticsView />
    </div>
  );
}
