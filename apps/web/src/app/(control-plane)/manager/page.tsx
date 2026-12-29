import { Suspense } from "react";
import { FactoryManagerPageClient } from "../_components/factory-manager-route";

export default function FactoryManagerPage() {
  return (
    <Suspense fallback={<div className="h-full bg-background" />}>
      <FactoryManagerPageClient />
    </Suspense>
  );
}
