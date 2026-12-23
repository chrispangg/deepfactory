import { Suspense } from "react";
import { BlueprintsPageClient } from "../../../_components/blueprints-route";

export default function BlueprintsPage() {
  return (
    <Suspense fallback={<div className="h-full bg-zinc-950" />}>
      <BlueprintsPageClient />
    </Suspense>
  );
}
