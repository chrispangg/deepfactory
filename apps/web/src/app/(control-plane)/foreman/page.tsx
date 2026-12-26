import { Suspense } from "react";
import { ForemanPageClient } from "../_components/foreman-route";

export default function ForemanPage() {
  return (
    <Suspense fallback={<div className="h-full bg-background" />}>
      <ForemanPageClient />
    </Suspense>
  );
}
