import { Suspense } from "react";
import { LegacyRedirect } from "../_components/legacy-redirect";

export default function LegacyRunsPage() {
  return (
    <Suspense>
      <LegacyRedirect />
    </Suspense>
  );
}
