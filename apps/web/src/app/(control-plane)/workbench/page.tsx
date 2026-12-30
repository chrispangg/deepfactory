import { Suspense } from "react";
import { RunWorkbench } from "@/features/workbench/components/run-workbench";

export default function WorkbenchPage() {
  return (
    <Suspense fallback={<div className="h-full bg-background" />}>
      <RunWorkbench />
    </Suspense>
  );
}
