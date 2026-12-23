import { Suspense } from "react";
import { LegacyRedirect } from "../_components/legacy-redirect";

export default function LegacyBlueprintsPage() {
  return (
    <Suspense>
      <LegacyRedirect />
    </Suspense>
  );
}
