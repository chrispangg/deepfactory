import { Suspense } from "react";
import { RunPageClient } from "../_components/run-route";

export default function RunsPage() {
  return (
    <Suspense fallback={<div className="h-full bg-zinc-950" />}>
      <RunPageClient />
    </Suspense>
  );
}
