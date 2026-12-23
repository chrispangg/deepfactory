import { Suspense } from "react";
import { LegacyRedirect } from "../_components/legacy-redirect";

export default function LegacyBenchmarksPage() {
  return (
    <Suspense>
      <LegacyRedirect />
    </Suspense>
  );
}
