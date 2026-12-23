import { Suspense } from "react";
import { LegacyRedirect } from "../_components/legacy-redirect";

export default function LegacyScoresPage() {
  return (
    <Suspense>
      <LegacyRedirect />
    </Suspense>
  );
}
