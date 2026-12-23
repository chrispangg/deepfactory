import { Suspense } from "react";
import { LegacyRedirect } from "../_components/legacy-redirect";

export default function LegacyAnalyticsPage() {
  return (
    <Suspense>
      <LegacyRedirect />
    </Suspense>
  );
}
