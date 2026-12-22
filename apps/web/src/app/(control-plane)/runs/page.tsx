import { Suspense } from "react";
import { CloudRunsPageClient } from "../_components/cloud-runs-route";

export default function RunsPage() {
  return (
    <Suspense fallback={<div className="h-full bg-zinc-950" />}>
      <CloudRunsPageClient />
    </Suspense>
  );
}
